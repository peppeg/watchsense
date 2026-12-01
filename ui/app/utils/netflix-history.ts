/**
 * Query GraphQL "ViewingHistoryPaginated" della pagina Netflix /settings/viewed (il pulsante
 * "Mostra altri"). Il gateway accetta solo query registrate, chieste per id (persisted query):
 * la usano la sync via cookie (server/utils/netflix.ts) e il bookmarklet.
 * Se Netflix cambia la query cambia anche l'id; la sync lo rilegge dal bundle della pagina.
 */
export const NETFLIX_HISTORY_QUERY = {
  operationName: 'ViewingHistoryPaginated',
  id: 'd17f5a15-6eff-464c-8099-1a1fe5a4d82c',
  version: 102,
} as const
