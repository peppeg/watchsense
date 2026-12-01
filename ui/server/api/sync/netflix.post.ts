import type Database from 'better-sqlite3'
import { getDb } from '../../utils/db'
import { setSyncStatus, type SyncFailureReason } from '../../utils/sync-helpers'
import {
  collectNetflixHistory,
  netflixAcceptLanguage,
  netflixCookieHeader,
  NETFLIX_VIEWING_ACTIVITY_URL,
  parseNetflixViewingPage,
  VIEWING_HISTORY_QUERY_ID,
  type NetflixViewedItem,
} from '../../utils/netflix'
import { getLocaleConfig } from '../../utils/locale'
import { getSecretConfig } from '../../utils/secrets'
import { cleanTitle, unnamedEpisodeTitle } from '../../utils/ingest-normalize'
import { moviesNoteParts, runIngest, type IngestRow } from '../../utils/ingest'
import { userError, userMessage, UserMessageError, type MessagePart } from '../../utils/user-message'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
const MAX_REDIRECTS = 3
/** Pagine GraphQL per sync quando non si sa fin dove arriva l'ultima (es. prima sync): ~500 visioni. */
const MAX_HISTORY_PAGES = 5
const HISTORY_PAGE_SIZE = 100
/** Margine sotto la visione più recente già importata (una visione ripresa cambia data). */
const HISTORY_MARK_MARGIN_MS = 2 * 24 * 60 * 60 * 1000
/** Fin dove è arrivata l'ultima sync completa: { profileGuid, lastWatchedMs }. */
const HISTORY_MARK_KEY = 'netflix_history_mark'

// Id della query GraphQL della cronologia: quello noto, oppure l'ultimo riletto dal bundle
let historyQueryId = VIEWING_HISTORY_QUERY_ID

/** Netflix rifiuta i cookie: 401/403, oppure redirect verso la pagina di login. */
function isNetflixAuthFailure(res: Response): boolean {
  if (res.status === 401 || res.status === 403) return true
  if (res.status >= 300 && res.status < 400) {
    return /\/login\b/i.test(res.headers.get('location') || '')
  }
  return false
}

/** Redirect verso un'altra pagina di www.netflix.com (es. /viewingactivity → /settings/viewed), oppure null. */
function netflixRedirect(res: Response, from: string): string | null {
  if (res.status < 300 || res.status >= 400) return null
  try {
    const next = new URL(res.headers.get('location') || '', from)
    return next.protocol === 'https:' && next.hostname === 'www.netflix.com' ? next.href : null
  } catch {
    return null
  }
}

/** Visione più recente dell'ultima sync completa, solo se dello stesso profilo. */
function readHistoryMark(db: Database.Database, profileGuid: string): number | null {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(HISTORY_MARK_KEY) as { value: string } | undefined
  try {
    const mark = row ? JSON.parse(row.value) : null
    return mark?.profileGuid === profileGuid && Number.isFinite(mark.lastWatchedMs) ? mark.lastWatchedMs : null
  } catch {
    return null
  }
}

export default defineEventHandler(async (event) => {
  const db = getDb()
  const body = await readBody(event).catch(() => ({}))

  let cookieString = body.cookies?.trim()
  if (!cookieString) {
    cookieString = getSecretConfig('netflix_cookies', db).value
  }

  if (!cookieString) {
    throw userError(400, userMessage('sync.netflix.noCookies'))
  }

  const request = {
    cookieHeader: netflixCookieHeader(cookieString),
    // Lingua della pagina dalla lingua TMDB (it-IT: intestazione storica)
    acceptLanguage: netflixAcceptLanguage(getLocaleConfig(db).tmdbLanguage),
    userAgent: USER_AGENT,
  }

  // Pagina della cronologia di visione, poi le pagine successive via GraphQL
  let viewedItems: NetflixViewedItem[] = []
  let profileGuid: string | null = null
  let historyError: Error | null = null
  // Solo il rifiuto esplicito dei cookie (401/403 o redirect al login) è 'auth':
  // errori di rete, risposte inattese e pagine non interpretabili restano 'error'.
  let reason: SyncFailureReason = 'error'
  try {
    let url = NETFLIX_VIEWING_ACTIVITY_URL
    let res: Response
    for (let hops = 0; ; hops++) {
      try {
        res = await fetch(url, {
          headers: {
            'Cookie': request.cookieHeader,
            'User-Agent': request.userAgent,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': request.acceptLanguage,
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err: any) {
        const cause = err?.cause?.code || err?.name || err?.message
        throw new UserMessageError(userMessage('sync.netflix.unreachable', {
          cause: cause ? String(cause) : { code: 'errors.network' },
        }))
      }

      if (isNetflixAuthFailure(res)) {
        reason = 'auth'
        throw new UserMessageError(userMessage('sync.netflix.cookiesExpired'))
      }
      const next = hops < MAX_REDIRECTS ? netflixRedirect(res, url) : null
      if (!next) break
      url = next
    }

    if (!res.ok) {
      throw new UserMessageError(userMessage('sync.netflix.http', { status: res.status }))
    }

    const page = parseNetflixViewingPage(await res.text())
    profileGuid = page.profileGuid
    const mark = profileGuid ? readHistoryMark(db, profileGuid) : null
    const history = await collectNetflixHistory(page, {
      ...request,
      queryId: historyQueryId,
      stopBeforeMs: mark === null ? null : mark - HISTORY_MARK_MARGIN_MS,
      maxPages: MAX_HISTORY_PAGES,
      pageSize: HISTORY_PAGE_SIZE,
    })
    historyQueryId = history.queryId
    viewedItems = history.items
    historyError = history.error
  } catch (err: any) {
    // Dettaglio con codice (errori noti, anche del parser) o testo grezzo dell'eccezione
    const detail: MessagePart | string = err instanceof UserMessageError
      ? { code: err.userMessage.code, ...(err.userMessage.params ? { params: err.userMessage.params } : {}) }
      : String(err?.message)
    const msg = userMessage('sync.netflix.failed', { detail })
    setSyncStatus('netflix', false, msg, reason)
    throw userError(reason === 'auth' ? 401 : 502, msg, { reason })
  }

  // Pagine successive non lette: si importano le visioni della pagina, con un avviso
  if (historyError) {
    console.warn(`[WatchSense] Netflix: could not load more viewing history, importing the ${viewedItems.length} views on the page only (${historyError.message})`)
  }

  const rows: IngestRow[] = viewedItems.map((item) => {
    const rawTitle = item.seriesTitle || item.title || ''
    // Episodio senza nome: identificativo stabile (titolo completo o movieID) invece di un
    // segnaposto fisso, così due episodi della stessa serie nello stesso giorno restano distinti
    const unnamed = !item.episodeTitle && item.seriesTitle
      ? unnamedEpisodeTitle({
        seriesTitle: item.seriesTitle,
        fullTitle: item.title,
        seasonDescriptor: item.seasonDescriptor,
        episodeId: item.movieID,
      })
      : null
    const episodeTitle = item.episodeTitle || unnamed?.episodeTitle || item.seasonDescriptor || '(film)'
    return {
      title: cleanTitle(rawTitle, 'netflix'),
      platform: 'netflix',
      watchedAt: item.date ? new Date(item.date).toISOString().split('T')[0]! : null,
      episodeTitle,
      legacyEpisodeTitles: unnamed?.legacy,
      // Senza seriesTitle è un film ('(film)'): registrato come 'movie', nessuna ricerca TMDB
      mediaType: episodeTitle === '(film)' ? 'movie' : 'tv',
    }
  })
  const result = await runIngest(rows)
  const episodesInserted = result.inserted - result.moviesInserted
  const moviesInserted = result.moviesInserted
  const enrichedCount = result.enriched

  const resultSummary = {
    service: 'netflix',
    syncedAt: new Date().toISOString(),
    viewedItemsRetrieved: viewedItems.length,
    episodesInserted,
    moviesInserted,
    showsEnriched: enrichedCount,
  }

  const setConfig = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)')
  setConfig.run('last_sync_timestamp', new Date().toISOString())
  setConfig.run('last_sync_result', JSON.stringify(resultSummary))
  // La prossima sync si ferma qui solo se questa ha letto tutto ciò che serviva: dopo un
  // errore di paginazione la prossima riparte dal segno precedente e recupera il resto
  const newest = Math.max(...viewedItems.map(item => item.date ?? -Infinity))
  if (profileGuid && !historyError && Number.isFinite(newest)) {
    setConfig.run(HISTORY_MARK_KEY, JSON.stringify({ profileGuid, lastWatchedMs: newest }))
  }

  const notes: (MessagePart | null)[] = [
    ...moviesNoteParts(result),
    historyError ? { code: 'sync.note.netflixPartial', params: { count: viewedItems.length } } : null,
  ]
  const msg = userMessage('sync.netflix.done', { viewed: viewedItems.length, episodes: episodesInserted }, notes)
  setSyncStatus('netflix', true, msg)

  return {
    ok: true,
    ...resultSummary,
    ...msg,
  }
})
