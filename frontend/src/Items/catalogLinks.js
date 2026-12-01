// The catalog's filters, as the page's address and the public API name them.
export const CATALOG_FILTERS = Object.freeze(['q', 'quality', 'category', 'slot', 'minLevel', 'maxLevel', 'profession'])

// The catalog's state in the page's address. Browsing by name without
// incomplete records is the default, so it is left out.
export function catalogState(queryString = '') {
  const query = new URLSearchParams(queryString)
  return Object.fromEntries([...CATALOG_FILTERS, 'sort', 'incomplete', 'after'].map((key) => [key, query.get(key) || '']))
}

function params(scope, options, keys) {
  const query = new URLSearchParams({ build: scope.gameBuild, locale: scope.locale })
  for (const key of keys) {
    const value = options[key]
    if (value != null && value !== '') query.set(key, value)
  }
  return query
}

export function catalogLink(itemId, scope, options = {}) {
  return `${itemId ? `/items/${itemId}` : '/items'}?${params(scope, options, [...CATALOG_FILTERS, 'sort', 'incomplete', 'after'])}`
}

// The public API's address for the same items. Its own defaults differ: it
// lists every record by id.
export function catalogRequest(scope, state = {}) {
  const query = params(scope, { ...state, sort: state.sort || 'name', records: state.incomplete ? '' : 'resolved' },
    [...CATALOG_FILTERS, 'sort', 'records', 'after'])
  return `/items?${query}`
}

// Another category, starting from its first page. A slot only narrows gear.
export function withCategory(state, category) {
  const gear = !category || /^(weapons|armor)(\/|$)/.test(category)
  return { ...state, category, slot: gear ? state.slot : '', after: '' }
}

// Whether anything narrows the catalog (how it is sorted does not).
export function isFiltered(state) {
  return CATALOG_FILTERS.some((key) => state[key])
}
