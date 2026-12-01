/**
 * Safe parser for the Netflix viewing history pages.
 *
 * The pages embed their state as a JavaScript object literal:
 *   netflix.reactContext = {...};</script>
 * The literal is JSON-like but uses JS-only string escapes (mainly `\xNN`).
 * It is treated strictly as data: extracted by brace matching, its string
 * escapes are normalised to valid JSON, and it is parsed with JSON.parse.
 * The same applies to the Apollo cache passed as a JS string to JSON.parse(…).
 * No remote code is ever evaluated.
 */
import { NETFLIX_HISTORY_QUERY } from '../../app/utils/netflix-history'
import { userMessage, UserMessageError } from './user-message'

const MARKER = /netflix\.reactContext\s*=\s*/g

/** Returns the source of the object literal assigned to netflix.reactContext, or null. */
export function extractReactContextLiteral(html: string): string | null {
  MARKER.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = MARKER.exec(html)) !== null) {
    const start = m.index + m[0].length
    if (html[start] !== '{') continue

    let depth = 0
    let quote: string | null = null
    for (let i = start; i < html.length; i++) {
      const ch = html[i]
      if (quote) {
        if (ch === '\\') { i++; continue }
        if (ch === quote) quote = null
        else if (ch === '\n' || ch === '\r') break // unterminated string: malformed
        continue
      }
      if (ch === '"' || ch === '\'') { quote = ch; continue }
      if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') {
        depth--
        if (depth === 0) return html.slice(start, i + 1)
        if (depth < 0) break
      }
    }
  }
  return null
}

function hex4(code: number): string {
  return '\\u' + code.toString(16).padStart(4, '0')
}

/**
 * Converts a JSON-like JS object literal into strict JSON by rewriting string
 * literals: JS-only escapes (\xNN, \', \v, \0, line continuations, identity
 * escapes) become JSON escapes; single-quoted strings become double-quoted.
 * Content outside strings is left untouched (JSON.parse rejects anything
 * that is not plain data, e.g. identifiers or function calls).
 */
export function jsLiteralToJson(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch !== '"' && ch !== '\'') { out += ch; i++; continue }

    const quote = ch
    out += '"'
    i++
    let closed = false
    while (i < n) {
      const c = src[i]
      if (c === quote) { out += '"'; i++; closed = true; break }
      if (c === '"') { out += '\\"'; i++; continue } // only possible inside '...'
      if (c !== '\\') {
        const code = c.charCodeAt(0)
        out += code < 0x20 ? hex4(code) : c
        i++
        continue
      }

      const e = src[i + 1]
      if (e === undefined) throw new Error('unterminated escape')
      switch (e) {
        case '"': case '\\': case '/': case 'b': case 'f': case 'n': case 'r': case 't':
          out += '\\' + e; i += 2; break
        case 'u': {
          const hex = src.slice(i + 2, i + 6)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += '\\u' + hex; i += 6; break }
          if (src[i + 2] === '{') {
            const close = src.indexOf('}', i + 3)
            const cp = close > 0 ? parseInt(src.slice(i + 3, close), 16) : NaN
            if (!Number.isFinite(cp) || cp > 0x10ffff) throw new Error('invalid \\u{} escape')
            out += JSON.stringify(String.fromCodePoint(cp)).slice(1, -1)
            i = close + 1
            break
          }
          throw new Error('invalid \\u escape')
        }
        case 'x': {
          const hex = src.slice(i + 2, i + 4)
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('invalid \\x escape')
          out += '\\u00' + hex.toLowerCase()
          i += 4
          break
        }
        case '\'': out += '\''; i += 2; break
        case 'v': out += '\\u000b'; i += 2; break
        case '0':
          if (/[0-9]/.test(src[i + 2] || '')) throw new Error('octal escapes are not supported')
          out += '\\u0000'; i += 2; break
        case '\r':
          i += src[i + 2] === '\n' ? 3 : 2; break // line continuation
        case '\n': case ' ': case ' ':
          i += 2; break
        default:
          // identity escape (e.g. \- \&): keep the character itself
          if (/[0-9]/.test(e)) throw new Error('octal escapes are not supported')
          out += e.charCodeAt(0) < 0x20 ? hex4(e.charCodeAt(0)) : e
          i += 2
      }
    }
    if (!closed) throw new Error('unterminated string')
  }
  return out
}

// ---------------------------------------------------------------------------
// Cronologia di visione
//
// Fino a inizio novembre 2026 la pagina era /viewingactivity, con l'elenco già pronto in
// `netflix.reactContext.models.vaModel.data.viewedItems`. Ora /viewingactivity rimanda (302)
// a /settings/viewed, renderizzata lato server: le prime visioni stanno nella cache Apollo
//   netflix.reactContext.models.graphql = JSON.parse('{"data":{…}}');
// e le successive si chiedono all'endpoint GraphQL della pagina ("Mostra altri"), che
// accetta solo query registrate (persisted query, per id). Entrambe le pagine si leggono
// solo come dati, come sopra; le visioni della nuova si convertono nel formato della vecchia.
// ---------------------------------------------------------------------------

/** Pagina "Cronologia di visione e valutazioni" (ci rimanda anche /viewingactivity). */
export const NETFLIX_VIEWING_ACTIVITY_URL = 'https://www.netflix.com/settings/viewed'

/** Endpoint GraphQL della pagina, stessa origine (`shakti.graphql.deployedClientUrl`). */
export const NETFLIX_GRAPHQL_URL = 'https://www.netflix.com/graphql'

/**
 * Id noto della query registrata "ViewingHistoryPaginated" (app/utils/netflix-history.ts).
 * Se Netflix cambia la query cambia anche l'id: si rilegge dal bundle JS della pagina
 * (findViewingHistoryQueryId).
 */
export const VIEWING_HISTORY_QUERY_ID: string = NETFLIX_HISTORY_QUERY.id

/** Visione nel formato della vecchia pagina (vaModel.viewedItems): lo usa anche la nuova. */
export interface NetflixViewedItem {
  /** Titolo della serie; assente per film e titoli singoli. */
  seriesTitle?: string
  /** Vecchia pagina: titolo completo ("Serie: Stagione 1: Episodio"). Nuova: titolo del film, '' per un episodio. */
  title: string
  episodeTitle?: string
  /** "Stagione 1", "Miniserie", … (nuova pagina: titolo della stagione). */
  seasonDescriptor?: string
  /** Id dell'episodio o del film. */
  movieID?: number | string
  /** Momento della visione (ms). */
  date?: number
}

export interface NetflixHistoryPage {
  /** Visioni, dalla più recente. */
  items: NetflixViewedItem[]
  hasNextPage: boolean
  /** Cursore della pagina successiva (null con hasNextPage: dall'inizio della cronologia). */
  endCursor: string | null
}

export interface NetflixViewingPage extends NetflixHistoryPage {
  /** Profilo della cronologia (null: vecchia pagina, nessuna paginazione). */
  profileGuid: string | null
  /** Bundle JS del client (assets.nflxext.com), per rileggere l'id della query se cambia. */
  clientScripts: string[]
}

type Deref = (value: any) => any
const inline: Deref = value => value
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * Una voce della cronologia GraphQL (ProfileViewingHistoryRecord) nel formato della vecchia
 * pagina; null se illeggibile. `deref` risolve i riferimenti `{ __ref }` della cache Apollo
 * (le risposte di rete hanno gli oggetti già annidati).
 */
export function historyRecordToItem(node: any, deref: Deref = inline): NetflixViewedItem | null {
  const video = deref(node?.video)
  if (!video || typeof video !== 'object') return null
  const date = typeof node.lastWatchedTimeMs === 'number' && Number.isFinite(node.lastWatchedTimeMs)
    ? node.lastWatchedTimeMs
    : undefined

  // Episodio di una serie; una Show senza episodio resta un episodio senza nome della serie
  const episode = (ep: any, show: any): NetflixViewedItem => ({
    seriesTitle: text(show?.title),
    title: '',
    episodeTitle: text(ep?.title) || undefined,
    seasonDescriptor: text(deref(ep?.parentSeason)?.title) || undefined,
    movieID: ep?.videoId ?? show?.videoId,
    date,
  })
  if (video.__typename === 'Episode') return episode(video, deref(video.parentShow))
  if (video.__typename === 'Show') return episode(deref(video.currentEpisode), video)

  // Film, contenuti speciali e titoli singoli
  const title = text(video.title)
  return title ? { title, movieID: video.videoId, date } : null
}

function historyConnectionToPage(connection: any, deref: Deref = inline): NetflixHistoryPage {
  const edges: any[] = Array.isArray(connection?.edges) ? connection.edges : []
  const items = edges
    .map(edge => historyRecordToItem(deref(deref(edge)?.node), deref))
    .filter((item): item is NetflixViewedItem => item !== null)
  const pageInfo = deref(connection?.pageInfo)
  const endCursor = text(pageInfo?.endCursor) || null
  return { items, hasNextPage: pageInfo?.hasNextPage === true && endCursor !== null, endCursor }
}

const GRAPHQL_CACHE_MARKER = /netflix\.reactContext\.models\.graphql\s*=\s*JSON\.parse\(\s*/g

/** Valore della stringa JS ('…' o "…") che inizia in `start`, oppure null. */
function readJsString(src: string, start: number): string | null {
  const quote = src[start]
  if (quote !== '"' && quote !== '\'') return null
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\') { i++; continue }
    if (ch === quote) return JSON.parse(jsLiteralToJson(src.slice(start, i + 1)))
    if (ch === '\n' || ch === '\r') return null
  }
  return null
}

/** Cache Apollo della pagina (`data`: ROOT_QUERY e oggetti per chiave), oppure null. */
export function extractGraphqlCache(html: string): Record<string, any> | null {
  GRAPHQL_CACHE_MARKER.lastIndex = 0
  const m = GRAPHQL_CACHE_MARKER.exec(html)
  if (!m) return null
  const json = readJsString(html, m.index + m[0].length)
  if (json === null) throw new Error('unterminated graphql cache')
  const data = JSON.parse(json)?.data
  return data && typeof data === 'object' ? data : null
}

const CLIENT_SCRIPT = /<script\b[^>]*\bsrc="(https:\/\/assets\.nflxext\.com\/[^"?#]+\.js)"/g

/**
 * Legge la pagina della cronologia, nuova (/settings/viewed) o vecchia (/viewingactivity).
 * Errore con codice se la cronologia non c'è (cookie di un altro sito, pagina cambiata)
 * o se i dati non si interpretano.
 */
export function parseNetflixViewingPage(html: string): NetflixViewingPage {
  let ctx: any = null
  let cache: Record<string, any> | null = null
  try {
    const literal = extractReactContextLiteral(html)
    if (literal) ctx = JSON.parse(jsLiteralToJson(literal))
    cache = extractGraphqlCache(html)
  } catch (err: any) {
    throw new UserMessageError(userMessage('sync.netflix.pageFormat', { detail: String(err?.message || 'parse failed') }))
  }

  // Vecchia pagina: elenco completo già nella pagina, nessuna paginazione
  const legacy = ctx?.models?.vaModel?.data?.viewedItems
  if (Array.isArray(legacy)) {
    return { items: legacy, hasNextPage: false, endCursor: null, profileGuid: null, clientScripts: [] }
  }

  const deref: Deref = value => (value && typeof value === 'object' && typeof value.__ref === 'string'
    ? cache?.[value.__ref]
    : value)
  const profile = deref(cache?.ROOT_QUERY?.currentProfile)
  const profileGuid = text(profile?.guid) || text(ctx?.models?.userInfo?.data?.userGuid) || null
  if (!profileGuid) throw new UserMessageError(userMessage('sync.netflix.historyNotFound'))

  // Nella cache il campo può avere gli argomenti nella chiave: viewingHistoryPaginated({…})
  const connection = profile && Object.entries(profile)
    .find(([key]) => key === 'viewingHistoryPaginated' || key.startsWith('viewingHistoryPaginated('))?.[1]
  // Senza visioni nella pagina si chiede la cronologia dall'inizio
  const page = connection ? historyConnectionToPage(connection, deref) : { items: [], hasNextPage: true, endCursor: null }
  const clientScripts = [...new Set([...html.matchAll(CLIENT_SCRIPT)].map(m => m[1]!))]
  return { ...page, profileGuid, clientScripts }
}

const QUERY_ID_IN_BUNDLE = /ViewingHistoryPaginatedDocument\s*=\s*\{\s*__meta__\s*:\s*\{\s*q\s*:\s*["']([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']/i

/** Id della query registrata "ViewingHistoryPaginated" nel bundle JS del client, oppure null. */
export function findViewingHistoryQueryId(js: string): string | null {
  return QUERY_ID_IN_BUNDLE.exec(js)?.[1]?.toLowerCase() ?? null
}

/** Il gateway non riconosce la query (id cambiato o non più registrato). */
export class NetflixQueryRejectedError extends Error {}

export interface NetflixRequestOptions {
  cookieHeader: string
  acceptLanguage: string
  userAgent: string
  timeoutMs?: number
}

/** Una pagina della cronologia dall'endpoint GraphQL (come "Mostra altri"). */
export async function fetchNetflixHistoryPage(
  opts: NetflixRequestOptions & { profileGuid: string, after: string | null, first: number, queryId: string },
): Promise<NetflixHistoryPage> {
  const res = await fetch(NETFLIX_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Cookie': opts.cookieHeader,
      'User-Agent': opts.userAgent,
      'Accept': 'application/json',
      'Accept-Language': opts.acceptLanguage,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      operationName: NETFLIX_HISTORY_QUERY.operationName,
      variables: { profileGuid: opts.profileGuid, first: opts.first, after: opts.after },
      extensions: { persistedQuery: { id: opts.queryId, version: NETFLIX_HISTORY_QUERY.version } },
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  })
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`)
  const body: any = await res.json()
  const connection = body?.data?.profile?.viewingHistoryPaginated
  if (connection) return historyConnectionToPage(connection)

  const errors: any[] = Array.isArray(body?.errors) ? body.errors : []
  const detail = errors.map(e => [e?.extensions?.errorDetail, e?.extensions?.code, e?.message].filter(Boolean).join(' ')).join('; ')
  if (/SAFELIST|PERSISTED_?QUERY/i.test(detail)) throw new NetflixQueryRejectedError(detail)
  throw new Error(`GraphQL: ${detail || 'no viewing history in the response'}`)
}

/** Id aggiornato della query dal bundle del client (solo da assets.nflxext.com), oppure null. */
async function discoverQueryId(clientScripts: string[], opts: NetflixRequestOptions): Promise<string | null> {
  for (const url of clientScripts.slice(0, 3)) {
    if (!url.startsWith('https://assets.nflxext.com/')) continue
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': opts.userAgent },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      })
      if (!res.ok) continue
      const id = findViewingHistoryQueryId(await res.text())
      if (id) return id
    } catch {
      // bundle irraggiungibile: si prova il successivo
    }
  }
  return null
}

export interface NetflixHistoryResult {
  items: NetflixViewedItem[]
  /** Id della query usato con successo (diverso da quello passato se riletto dal bundle). */
  queryId: string
  /** Paginazione interrotta da un errore: `items` sono solo una parte delle visioni richieste. */
  error: Error | null
}

/**
 * Visioni dalla pagina più quelle delle pagine GraphQL successive, finché la cronologia
 * finisce, si arriva a visioni più vecchie di `stopBeforeMs` (già importate) o si sono
 * lette `maxPages` pagine. Se il gateway rifiuta l'id della query lo si rilegge una volta
 * dal bundle del client; un errore non annulla le visioni già lette (`error`).
 */
export async function collectNetflixHistory(
  page: NetflixViewingPage,
  opts: NetflixRequestOptions & { queryId: string, stopBeforeMs: number | null, maxPages: number, pageSize: number },
): Promise<NetflixHistoryResult> {
  const items = [...page.items]
  let queryId = opts.queryId
  const reachedKnown = (batch: NetflixViewedItem[]) => {
    const oldest = batch.at(-1)?.date
    return opts.stopBeforeMs !== null && oldest !== undefined && oldest < opts.stopBeforeMs
  }

  let after = page.endCursor
  let more = page.hasNextPage && page.profileGuid !== null && !reachedKnown(page.items)
  let rediscovered = false
  for (let n = 0; more && n < opts.maxPages; n++) {
    let next: NetflixHistoryPage
    try {
      next = await fetchNetflixHistoryPage({ ...opts, profileGuid: page.profileGuid!, after, first: opts.pageSize, queryId })
    } catch (err: any) {
      if (err instanceof NetflixQueryRejectedError && !rediscovered) {
        rediscovered = true
        const fresh = await discoverQueryId(page.clientScripts, opts)
        if (fresh && fresh !== queryId) {
          queryId = fresh
          n-- // stessa pagina con il nuovo id
          continue
        }
      }
      return { items, queryId, error: err instanceof Error ? err : new Error(String(err)) }
    }
    items.push(...next.items)
    after = next.endCursor
    more = next.hasNextPage && !reachedKnown(next.items)
  }
  return { items, queryId, error: null }
}

/**
 * Accept-Language per la pagina attività di Netflix dalla lingua TMDB.
 * `it-IT` dà l'intestazione storica; le altre la lingua scelta con l'inglese di riserva.
 */
export function netflixAcceptLanguage(tmdbLanguage: string): string {
  const [lang = 'en'] = tmdbLanguage.split('-')
  if (lang === 'en') return `${tmdbLanguage},en;q=0.9`
  return `${tmdbLanguage},${lang};q=0.9,en-US;q=0.8,en;q=0.7`
}

/**
 * Header Cookie dai cookie incollati nelle Impostazioni. Formati accettati:
 * - stringa header `NetflixId=…; SecureNetflixId=…` (anche "Header String" di Cookie-Editor,
 *   con tutti i cookie del sito: si inviano così come sono), eventualmente preceduta da `Cookie:`;
 * - JSON di Cookie-Editor (array di { name, value }) o oggetto { nome: valore };
 * - un cookie per riga (`nome=valore`, `nome: valore` o separato da tab, es. copiato da DevTools).
 */
export function netflixCookieHeader(raw: string): string {
  const cookieString = raw.trim().replace(/^cookie:\s*/i, '')
  if (cookieString.startsWith('{') || cookieString.startsWith('[')) {
    try {
      const parsed = JSON.parse(cookieString)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((c: any) => c && c.name && c.value)
          .map((c: any) => `${c.name}=${c.value}`)
          .join('; ')
      }
      return Object.entries(parsed)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ')
    } catch {
      return cookieString
    }
  }
  if (cookieString.includes('\n')) {
    return cookieString
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => line.replace(/^([a-zA-Z0-9_\-\.]+)\s*[:=\t]\s*(.*)$/, '$1=$2'))
      .join('; ')
  }
  return cookieString
}
