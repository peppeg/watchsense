import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createError } from 'h3'

// Cronologia Netflix: nuova pagina /settings/viewed (cache Apollo + GraphQL paginato),
// vecchia pagina /viewingactivity (vaModel) e sync via cookie dall'inizio alla fine.

const dir = mkdtempSync(join(tmpdir(), 'watchsense-test-'))
process.env.DATABASE_PATH = join(dir, 'test.db')
delete process.env.TMDB_API_KEY

vi.stubGlobal('defineEventHandler', (fn: any) => fn)
vi.stubGlobal('readBody', async (event: any) => event.body)
vi.stubGlobal('createError', createError)

const netflix = await import('../server/utils/netflix')
const { getDb } = await import('../server/utils/db')
const syncNetflix = (await import('../server/api/sync/netflix.post')).default as any

const GUID = 'PROFILEGUID1'
const BUNDLE = 'https://assets.nflxext.com/web/ffe/wp/ui/account/sapphire/apps/ViewingAndRatingActivity/viewingAndRatingActivityClient.abc123.js'
const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 11, 1, 20, 0, 0) // 2026-12-01

// Oggi come nelle risposte GraphQL di rete: oggetti annidati
const episode = (show: string, season: string, title: string, id: number, ms: number) => ({
  __typename: 'ProfileViewingHistoryRecord',
  lastWatchedTimeMs: ms,
  video: {
    __typename: 'Episode', videoId: id, title,
    parentSeason: { __typename: 'Season', videoId: id + 1000, title: season },
    parentShow: { __typename: 'Show', videoId: id + 2000, title: show },
  },
})
const movie = (title: string, id: number, ms: number) => ({
  __typename: 'ProfileViewingHistoryRecord',
  lastWatchedTimeMs: ms,
  video: { __typename: 'Movie', videoId: id, title },
})
const connection = (nodes: any[], hasNextPage: boolean, endCursor: string | null) => ({
  __typename: 'ViewingHistoryConnection',
  edges: nodes.map((node, i) => ({ __typename: 'ViewingHistoryEdge', cursor: `c${i}`, node })),
  pageInfo: { __typename: 'PageInfo', hasNextPage, endCursor },
})

/** Cache Apollo normalizzata come nella pagina: oggetti per chiave e riferimenti { __ref }. */
function apolloCache(nodes: any[], hasNextPage: boolean, endCursor: string | null) {
  const data: Record<string, any> = {}
  const put = (obj: any) => {
    const key = `${obj.__typename}:${JSON.stringify({ videoId: obj.videoId })}`
    data[key] = obj
    return { __ref: key }
  }
  const edges = nodes.map((node, i) => {
    const v = node.video
    const video = v.__typename === 'Episode'
      ? put({ ...v, parentSeason: put(v.parentSeason), parentShow: put(v.parentShow) })
      : put(v)
    return { __typename: 'ViewingHistoryEdge', cursor: `c${i}`, node: { ...node, video } }
  })
  const profileKey = `Profile:${JSON.stringify({ guid: GUID })}`
  data[profileKey] = {
    __typename: 'Profile', guid: GUID, name: 'Mary&Peppe',
    viewingHistoryPaginated: { __typename: 'ViewingHistoryConnection', totalCount: 0, edges, pageInfo: { __typename: 'PageInfo', hasNextPage, endCursor } },
  }
  data.ROOT_QUERY = { __typename: 'Query', currentProfile: { __ref: profileKey } }
  return { data }
}

/** Stringa JS con apici singoli come la scrive Netflix (backslash raddoppiati, apostrofi in \x27). */
function jsString(json: string): string {
  return `'${json.replace(/\\/g, '\\\\').replace(/'/g, '\\x27')}'`
}

function newPage(nodes: any[], hasNextPage = true, endCursor: string | null = 'cursor-1'): string {
  const ctx = { models: { userInfo: { data: { userGuid: GUID, name: 'Peppe \x27s' } }, pageProperties: { data: {} } } }
  return '<!doctype html><html><head><title>Cronologia di visione e valutazioni - Account - Netflix</title></head><body>'
    + `<div id="appMountPoint"></div><script>netflix = {}; netflix.reactContext = ${JSON.stringify(ctx)};</script>`
    + `<script>netflix.reactContext.models.graphql = JSON.parse(${jsString(JSON.stringify(apolloCache(nodes, hasNextPage, endCursor)))});</script>`
    + `<script src="${BUNDLE}" defer="" crossorigin="anonymous"></script>`
    + '<script type="text/javascript" src="https://help.nflxext.com/helpcenter/OneTrust/otSDKStub.js"></script>'
    + '</body></html>'
}

function legacyPage(viewedItems: any[]): string {
  const ctx = { models: { vaModel: { data: { viewedItems } } } }
  return `<html><script>netflix.reactContext = ${JSON.stringify(ctx).replace(/'/g, '\\x27')};</script></html>`
}

const json = (body: any, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const html = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })
const gqlPage = (nodes: any[], hasNextPage: boolean, endCursor: string | null) =>
  json({ data: { profile: { __typename: 'Profile', guid: GUID, viewingHistoryPaginated: connection(nodes, hasNextPage, endCursor) } } })
const notSafelisted = () => json({ errors: [{ message: 'Invalid Query', extensions: { errorType: 'BAD_REQUEST', errorDetail: 'QUERY_NOT_SAFELISTED' } }] })

interface Call { url: string, body?: any, headers?: Record<string, string> }
let calls: Call[] = []
/** fetch finto: `routes` riceve ogni richiesta e restituisce la risposta (404 se non gestita). */
function stubFetch(routes: (call: Call) => Response | undefined) {
  calls = []
  vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
    const call: Call = { url: String(url), body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers }
    calls.push(call)
    return routes(call) ?? new Response('not found', { status: 404 })
  })
}

const request = { cookieHeader: 'NetflixId=a; SecureNetflixId=b', acceptLanguage: 'it-IT', userAgent: 'UA' }
const collectOpts = { ...request, queryId: netflix.VIEWING_HISTORY_QUERY_ID, stopBeforeMs: null, maxPages: 5, pageSize: 100 }

afterEach(() => {
  vi.stubGlobal('fetch', async () => { throw new Error('fetch non previsto') })
})
afterAll(() => {
  vi.unstubAllGlobals()
  getDb().close()
  rmSync(dir, { recursive: true, force: true })
})

describe('pagina della cronologia (parseNetflixViewingPage)', () => {
  it('nuova pagina: visioni dalla cache Apollo, profilo, cursore e bundle del client', () => {
    const page = netflix.parseNetflixViewingPage(newPage([
      episode('Ultima notte a Tremor', 'Miniserie', 'Non uscire di casa', 81618037, T0),
      movie('All\'ombra della luna', 80231903, T0 - 1000),
    ]))
    expect(page.profileGuid).toBe(GUID)
    expect(page.hasNextPage).toBe(true)
    expect(page.endCursor).toBe('cursor-1')
    expect(page.clientScripts).toEqual([BUNDLE])
    expect(page.items).toEqual([
      { seriesTitle: 'Ultima notte a Tremor', title: '', episodeTitle: 'Non uscire di casa', seasonDescriptor: 'Miniserie', movieID: 81618037, date: T0 },
      { title: 'All\'ombra della luna', movieID: 80231903, date: T0 - 1000 },
    ])
  })

  it('nuova pagina senza altre visioni: niente paginazione', () => {
    const page = netflix.parseNetflixViewingPage(newPage([movie('Film', 1, T0)], false, null))
    expect(page.hasNextPage).toBe(false)
  })

  it('cache senza cronologia ma con il profilo: si chiede la cronologia dall\'inizio', () => {
    const page = netflix.parseNetflixViewingPage(newPage([]).replace(/"viewingHistoryPaginated"/, '"otherField"'))
    expect(page).toMatchObject({ items: [], hasNextPage: true, endCursor: null, profileGuid: GUID })
  })

  it('vecchia pagina (vaModel): elenco così com\'è, senza paginazione', () => {
    const items = [{ seriesTitle: 'Dark', title: 'Dark: Stagione 1: Segreti', episodeTitle: 'Segreti', date: T0, movieID: 1 }]
    const page = netflix.parseNetflixViewingPage(legacyPage(items))
    expect(page).toEqual({ items, hasNextPage: false, endCursor: null, profileGuid: null, clientScripts: [] })
  })

  it('nessuna cronologia nella pagina: errore historyNotFound', () => {
    expect(() => netflix.parseNetflixViewingPage('<html><body>Accedi</body></html>'))
      .toThrow(expect.objectContaining({ userMessage: expect.objectContaining({ code: 'sync.netflix.historyNotFound' }) }))
  })

  it('cache Apollo malformata: errore pageFormat', () => {
    const broken = '<script>netflix.reactContext.models.graphql = JSON.parse(\'{"data":{"ROOT_QUERY":\');</script>'
    expect(() => netflix.parseNetflixViewingPage(broken))
      .toThrow(expect.objectContaining({ userMessage: expect.objectContaining({ code: 'sync.netflix.pageFormat' }) }))
  })
})

describe('voci GraphQL (historyRecordToItem)', () => {
  it('episodio, serie con episodio corrente, serie senza episodio, film', () => {
    expect(netflix.historyRecordToItem(episode('Fool Night', 'Fool Night', 'Giglio ragno rosso', 81991078, T0)))
      .toEqual({ seriesTitle: 'Fool Night', title: '', episodeTitle: 'Giglio ragno rosso', seasonDescriptor: 'Fool Night', movieID: 81991078, date: T0 })
    const show = { __typename: 'Show', videoId: 9, title: 'Dark', currentEpisode: { videoId: 10, title: 'Segreti', parentSeason: { title: 'Stagione 1' } } }
    expect(netflix.historyRecordToItem({ video: show, lastWatchedTimeMs: T0 }))
      .toEqual({ seriesTitle: 'Dark', title: '', episodeTitle: 'Segreti', seasonDescriptor: 'Stagione 1', movieID: 10, date: T0 })
    // Serie senza episodio: episodio senza nome (mai un film)
    expect(netflix.historyRecordToItem({ video: { __typename: 'Show', videoId: 9, title: 'Dark' }, lastWatchedTimeMs: T0 }))
      .toEqual({ seriesTitle: 'Dark', title: '', episodeTitle: undefined, seasonDescriptor: undefined, movieID: 9, date: T0 })
    expect(netflix.historyRecordToItem(movie('Film', 5, T0))).toEqual({ title: 'Film', movieID: 5, date: T0 })
  })

  it('episodio senza serie: titolo della serie vuoto (ignorato e contato da runIngest)', () => {
    const item = netflix.historyRecordToItem({ video: { __typename: 'Episode', videoId: 1, title: 'Episodio 6' }, lastWatchedTimeMs: T0 })
    expect(item).toMatchObject({ seriesTitle: '', title: '', episodeTitle: 'Episodio 6' })
  })

  it('voce senza video o senza titolo: null', () => {
    expect(netflix.historyRecordToItem({})).toBeNull()
    expect(netflix.historyRecordToItem({ video: { __typename: 'Movie', videoId: 1 } })).toBeNull()
  })
})

describe('id della query nel bundle (findViewingHistoryQueryId)', () => {
  it('legge l\'id della query registrata', () => {
    const js = 'n.ViewingHistoryPaginatedDocument={__meta__:{q:"0A1B2C3D-0000-4000-8000-123456789ABC"},kind:"Document",definitions:[]}'
    expect(netflix.findViewingHistoryQueryId(js)).toBe('0a1b2c3d-0000-4000-8000-123456789abc')
    expect(netflix.findViewingHistoryQueryId('var x=1')).toBeNull()
  })
})

describe('paginazione GraphQL (collectNetflixHistory)', () => {
  const pageOf = (nodes: any[]) => netflix.parseNetflixViewingPage(newPage(nodes))

  it('chiede le pagine successive con la query registrata finché la cronologia finisce', async () => {
    stubFetch(({ url, body }) => {
      if (url !== netflix.NETFLIX_GRAPHQL_URL) return undefined
      return body.variables.after === 'cursor-1'
        ? gqlPage([episode('Dark', 'Stagione 1', 'Segreti', 1, T0 - DAY)], true, 'cursor-2')
        : gqlPage([movie('Film', 2, T0 - 2 * DAY)], false, null)
    })
    const res = await netflix.collectNetflixHistory(pageOf([movie('Primo', 3, T0)]), collectOpts)
    expect(res.error).toBeNull()
    expect(res.items.map(i => i.seriesTitle || i.title)).toEqual(['Primo', 'Dark', 'Film'])
    expect(calls).toHaveLength(2)
    expect(calls[0]!.body).toEqual({
      operationName: 'ViewingHistoryPaginated',
      variables: { profileGuid: GUID, first: 100, after: 'cursor-1' },
      extensions: { persistedQuery: { id: netflix.VIEWING_HISTORY_QUERY_ID, version: 102 } },
    })
    expect(calls[0]!.headers).toMatchObject({ 'Cookie': request.cookieHeader, 'Accept-Language': 'it-IT' })
  })

  it('si ferma alle visioni già importate (stopBeforeMs)', async () => {
    stubFetch(({ url }) => url === netflix.NETFLIX_GRAPHQL_URL
      ? gqlPage([movie('Vecchio', 2, T0 - 10 * DAY)], true, 'cursor-2')
      : undefined)
    const res = await netflix.collectNetflixHistory(pageOf([movie('Nuovo', 1, T0)]), { ...collectOpts, stopBeforeMs: T0 - 5 * DAY })
    expect(res.items).toHaveLength(2)
    expect(calls).toHaveLength(1)
  })

  it('nessuna richiesta se la pagina arriva già alle visioni importate', async () => {
    stubFetch(() => undefined)
    const res = await netflix.collectNetflixHistory(pageOf([movie('Nuovo', 1, T0), movie('Vecchio', 2, T0 - 10 * DAY)]), { ...collectOpts, stopBeforeMs: T0 - 5 * DAY })
    expect(res.items).toHaveLength(2)
    expect(calls).toHaveLength(0)
  })

  it('al massimo maxPages pagine', async () => {
    let n = 0
    stubFetch(({ url }) => url === netflix.NETFLIX_GRAPHQL_URL ? gqlPage([movie(`F${++n}`, n, T0 - n * DAY)], true, `cursor-${n + 1}`) : undefined)
    const res = await netflix.collectNetflixHistory(pageOf([movie('Primo', 0, T0)]), { ...collectOpts, maxPages: 3 })
    expect(res.items).toHaveLength(4)
    expect(calls).toHaveLength(3)
    expect(res.error).toBeNull()
  })

  it('query non più registrata: rilegge l\'id dal bundle e riprova la stessa pagina', async () => {
    const fresh = '11111111-2222-4333-8444-555555555555'
    stubFetch(({ url, body }) => {
      if (url === BUNDLE) return new Response(`a.ViewingHistoryPaginatedDocument={__meta__:{q:"${fresh}"},kind:"Document"}`)
      if (url !== netflix.NETFLIX_GRAPHQL_URL) return undefined
      return body.extensions.persistedQuery.id === fresh ? gqlPage([movie('Film', 2, T0 - DAY)], false, null) : notSafelisted()
    })
    const res = await netflix.collectNetflixHistory(pageOf([movie('Primo', 1, T0)]), collectOpts)
    expect(res.error).toBeNull()
    expect(res.queryId).toBe(fresh)
    expect(res.items).toHaveLength(2)
    expect(calls.map(c => c.url)).toEqual([netflix.NETFLIX_GRAPHQL_URL, BUNDLE, netflix.NETFLIX_GRAPHQL_URL])
    expect(calls[2]!.body.variables.after).toBe('cursor-1')
  })

  it('id non ritrovato nel bundle: visioni della pagina ed errore', async () => {
    stubFetch(({ url }) => url === BUNDLE ? new Response('var x=1') : url === netflix.NETFLIX_GRAPHQL_URL ? notSafelisted() : undefined)
    const res = await netflix.collectNetflixHistory(pageOf([movie('Primo', 1, T0)]), collectOpts)
    expect(res.items).toHaveLength(1)
    expect(res.error).toBeInstanceOf(netflix.NetflixQueryRejectedError)
    expect(res.queryId).toBe(netflix.VIEWING_HISTORY_QUERY_ID)
  })

  it('errore a metà: tiene le visioni già lette', async () => {
    stubFetch(({ url, body }) => {
      if (url !== netflix.NETFLIX_GRAPHQL_URL) return undefined
      return body.variables.after === 'cursor-1' ? gqlPage([movie('Secondo', 2, T0 - DAY)], true, 'cursor-2') : json({}, 500)
    })
    const res = await netflix.collectNetflixHistory(pageOf([movie('Primo', 1, T0)]), collectOpts)
    expect(res.items.map(i => i.title)).toEqual(['Primo', 'Secondo'])
    expect(res.error?.message).toBe('GraphQL HTTP 500')
  })
})

describe('sync via cookie (POST /api/sync/netflix)', () => {
  const db = () => getDb()
  const status = () => JSON.parse((db().prepare("SELECT value FROM config WHERE key = 'last_sync_status_netflix'").get() as any).value)
  const mark = () => (db().prepare("SELECT value FROM config WHERE key = 'netflix_history_mark'").get() as any)?.value
  const rows = () => db().prepare("SELECT title, episode_title, watched_at, media_type FROM shows WHERE platform = 'netflix' ORDER BY watched_at DESC, title").all()
  const event = { body: { cookies: 'NetflixId=a; SecureNetflixId=b' } }

  beforeEach(() => {
    db().prepare("DELETE FROM shows").run()
    db().prepare("DELETE FROM config WHERE key IN ('netflix_history_mark', 'last_sync_status_netflix')").run()
  })

  it('segue /viewingactivity → /settings/viewed, legge pagina e GraphQL e salva il segno', async () => {
    stubFetch(({ url }) => {
      if (url === 'https://www.netflix.com/settings/viewed') return redirect('/settings/viewed/profile')
      if (url === 'https://www.netflix.com/settings/viewed/profile') {
        return html(newPage([episode('Ultima notte a Tremor', 'Miniserie', 'Non uscire di casa', 81618037, T0)]))
      }
      if (url === netflix.NETFLIX_GRAPHQL_URL) {
        return gqlPage([episode('Fool Night', 'Fool Night', 'Bacca di zaffiro', 81991079, T0 - DAY), movie('All\'ombra della luna', 80231903, T0 - 2 * DAY)], false, null)
      }
      return undefined
    })
    const res = await syncNetflix(event)
    expect(res).toMatchObject({ ok: true, viewedItemsRetrieved: 3, episodesInserted: 2, moviesInserted: 1 })
    expect(rows()).toEqual([
      { title: 'Ultima notte a Tremor', episode_title: 'Non uscire di casa', watched_at: '2026-12-01', media_type: 'tv' },
      { title: 'Fool Night', episode_title: 'Bacca di zaffiro', watched_at: '2026-11-30', media_type: 'tv' },
      { title: 'All\'ombra della luna', episode_title: '(film)', watched_at: '2026-11-29', media_type: 'movie' },
    ])
    expect(JSON.parse(mark())).toEqual({ profileGuid: GUID, lastWatchedMs: T0 })
    expect(status()).toMatchObject({ ok: true, code: 'sync.netflix.done' })
    expect(status().notes?.some((n: any) => n.code === 'sync.note.netflixPartial')).toBeFalsy()
  })

  it('con il segno salvato si ferma alle visioni già importate', async () => {
    db().prepare("INSERT INTO config (key, value) VALUES ('netflix_history_mark', ?)").run(JSON.stringify({ profileGuid: GUID, lastWatchedMs: T0 - 10 * DAY }))
    stubFetch(({ url }) => {
      if (url === 'https://www.netflix.com/settings/viewed') {
        return html(newPage([movie('Nuovo', 1, T0), movie('Vecchio', 2, T0 - 20 * DAY)]))
      }
      return undefined
    })
    const res = await syncNetflix(event)
    expect(res.viewedItemsRetrieved).toBe(2)
    expect(calls.map(c => c.url)).toEqual(['https://www.netflix.com/settings/viewed'])
    expect(JSON.parse(mark()).lastWatchedMs).toBe(T0)
  })

  it('segno di un altro profilo: ignorato', async () => {
    db().prepare("INSERT INTO config (key, value) VALUES ('netflix_history_mark', ?)").run(JSON.stringify({ profileGuid: 'ALTRO', lastWatchedMs: T0 }))
    stubFetch(({ url }) => {
      if (url === 'https://www.netflix.com/settings/viewed') return html(newPage([movie('Nuovo', 1, T0)]))
      if (url === netflix.NETFLIX_GRAPHQL_URL) return gqlPage([movie('Vecchio', 2, T0 - 20 * DAY)], false, null)
      return undefined
    })
    const res = await syncNetflix(event)
    expect(res.viewedItemsRetrieved).toBe(2)
    expect(JSON.parse(mark())).toEqual({ profileGuid: GUID, lastWatchedMs: T0 })
  })

  it('GraphQL non disponibile: importa la pagina, avvisa e non sposta il segno', async () => {
    const old = JSON.stringify({ profileGuid: GUID, lastWatchedMs: T0 - 30 * DAY })
    db().prepare("INSERT INTO config (key, value) VALUES ('netflix_history_mark', ?)").run(old)
    stubFetch(({ url }) => {
      if (url === 'https://www.netflix.com/settings/viewed') return html(newPage([movie('Nuovo', 1, T0)]))
      if (url === netflix.NETFLIX_GRAPHQL_URL) return json({}, 503)
      return undefined
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await syncNetflix(event)
    warn.mockRestore()
    expect(res).toMatchObject({ ok: true, viewedItemsRetrieved: 1 })
    expect(res.notes).toContainEqual({ code: 'sync.note.netflixPartial', params: { count: 1 } })
    expect(res.message).toContain('Netflix non ha restituito il resto della cronologia: letta solo la visione più recente')
    expect(mark()).toBe(old)
  })

  it('redirect al login: cookie scaduti (401, reason auth)', async () => {
    stubFetch(({ url }) => url === 'https://www.netflix.com/settings/viewed' ? redirect('https://www.netflix.com/it/login?nextpage=x') : undefined)
    await expect(syncNetflix(event)).rejects.toMatchObject({ statusCode: 401, data: { reason: 'auth' } })
    expect(status()).toMatchObject({ ok: false, reason: 'auth' })
  })

  it('redirect fuori da www.netflix.com: errore HTTP, non seguito', async () => {
    stubFetch(({ url }) => url === 'https://www.netflix.com/settings/viewed' ? redirect('https://example.com/x') : undefined)
    await expect(syncNetflix(event)).rejects.toMatchObject({ statusCode: 502 })
    expect(calls).toHaveLength(1)
    expect(status().params.detail).toEqual({ code: 'sync.netflix.http', params: { status: 302 } })
  })

  it('vecchia pagina ancora servita: importata come prima, senza GraphQL', async () => {
    stubFetch(({ url }) => url === 'https://www.netflix.com/settings/viewed'
      ? redirect('/viewingactivity')
      : url === 'https://www.netflix.com/viewingactivity'
        ? html(legacyPage([{ seriesTitle: 'Dark', title: 'Dark: Stagione 1: Segreti', episodeTitle: 'Segreti', date: T0, movieID: 1 }]))
        : undefined)
    const res = await syncNetflix(event)
    expect(res).toMatchObject({ ok: true, viewedItemsRetrieved: 1, episodesInserted: 1 })
    expect(calls.map(c => c.url)).toEqual(['https://www.netflix.com/settings/viewed', 'https://www.netflix.com/viewingactivity'])
    expect(mark()).toBeUndefined()
  })
})

describe('deduplicazione con i titoli troncati dalla vecchia pagina', async () => {
  const { netflixShapes, netflixShapesMatch } = await import('../server/utils/netflix-dedup')
  const same = (a: { title: string, episodeTitle: string }, b: { title: string, episodeTitle: string }) =>
    netflixShapes(a).some(x => netflixShapes(b).some(y => netflixShapesMatch(x, y)))

  it('titolo della serie o dell\'episodio troncato con "..." = titolo intero', () => {
    expect(same(
      { title: 'STEEL BALL RUN - Le bizzarre avventure...', episodeTitle: 'STEEL BALL RUN' },
      { title: 'STEEL BALL RUN - Le bizzarre avventure di JoJo', episodeTitle: 'STEEL BALL RUN' },
    )).toBe(true)
    expect(same(
      { title: 'WITCH WATCH', episodeTitle: 'Una gigantesca novellina / Andiamo alla tavola calda / La classe volante' },
      { title: 'WITCH WATCH', episodeTitle: 'Una gigantesca novellina / Andiamo alla...' },
    )).toBe(true)
  })

  it('virgolette ignorate (il CSV le perde)', () => {
    expect(same(
      { title: 'KILL BLUE', episodeTitle: 'KILL BLUE: Che ne dici di un Grazie?' },
      { title: 'KILL BLUE', episodeTitle: 'Che ne dici di un "Grazie"?' },
    )).toBe(true)
  })

  it('prefisso corto o diverso: episodi distinti', () => {
    expect(same({ title: 'Dark', episodeTitle: 'Episodio...' }, { title: 'Dark', episodeTitle: 'Episodio 1' })).toBe(false)
    expect(same(
      { title: 'WITCH WATCH', episodeTitle: 'Una gigantesca novellina / Andiamo alla...' },
      { title: 'WITCH WATCH', episodeTitle: 'Una gigantesca novellina / Torniamo a casa' },
    )).toBe(false)
    expect(same(
      { title: 'Altra serie con titolo lungo...', episodeTitle: 'Pilot' },
      { title: 'STEEL BALL RUN - Le bizzarre avventure di JoJo', episodeTitle: 'Pilot' },
    )).toBe(false)
  })

  it('la sync non reinserisce una visione salvata con il titolo troncato', async () => {
    getDb().prepare('DELETE FROM shows').run()
    getDb().prepare("DELETE FROM config WHERE key = 'netflix_history_mark'").run()
    getDb().prepare("INSERT INTO shows (title, platform, watched_at, episode_title) VALUES ('WITCH WATCH', 'netflix', '2026-12-01', 'Una gigantesca novellina / Andiamo alla...')").run()
    stubFetch(({ url }) => url === 'https://www.netflix.com/settings/viewed'
      ? html(newPage([episode('WITCH WATCH', 'WITCH WATCH', 'Una gigantesca novellina / Andiamo alla tavola calda / La classe volante', 1, T0)], false, null))
      : undefined)
    const res = await syncNetflix({ body: { cookies: 'NetflixId=a' } })
    expect(res).toMatchObject({ ok: true, viewedItemsRetrieved: 1, episodesInserted: 0 })
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM shows WHERE platform = 'netflix'").get()).toEqual({ n: 1 })
  })
})
