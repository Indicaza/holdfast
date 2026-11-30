export function catalogParams(scope, { q, quality, after } = {}) {
  const query = new URLSearchParams({ build: scope.gameBuild, locale: scope.locale })
  if (q) query.set('q', q)
  if (quality != null && quality !== '') query.set('quality', quality)
  if (after) query.set('after', after)
  return query
}

export function catalogLink(itemId, scope, options = {}) {
  return `${itemId ? `/items/${itemId}` : '/items'}?${catalogParams(scope, options)}`
}
