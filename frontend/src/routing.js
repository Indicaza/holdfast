// The site's URL map. Guildweaver's own pages sit at the top level; every
// other first segment is a guild's slug, with that guild's pages under it:
//
//   /                      guild directory
//   /register              register a guild
//   /items, /guildweaver, /privacy, /admin, /join
//   /:slug                 a guild's home
//   /:slug/quests, /:slug/members, /:slug/members/:id, /:slug/charter,
//   /:slug/ranks, /:slug/intelligence, /:slug/about (its directory listing)
//
// The backend keeps the same old-path redirects (backend/src/Production/
// legacyRedirects.js) and reserves every top-level segment below so no guild
// can take its slug (backend/src/Guild/Directory/guildDirectoryModel.js).

export const HOLDFAST_SLUG = 'holdfast'

const HOLDFAST_SECTIONS = new Set(['charter', 'ranks', 'quests', 'members', 'member'])
const HOLDFAST_SECTION_PATH = /^\/holdfast\/(?:charter|ranks|quests|members(?:\/[^/]+)?)$/

export const GUILD_SECTIONS = ['quests', 'members', 'charter', 'ranks', 'intelligence', 'about']

// First path segments that are not guild slugs: the platform's pages, the
// server's own paths, old paths that now redirect, and public asset folders.
export const RESERVED_TOP_LEVEL_SEGMENTS = [
  'register', 'items', 'guildweaver', 'download', 'dashboard', 'map', 'account', 'privacy', 'admin', 'join',
  'api', 'auth', 'assets',
  'guilds', 'guildos', ...GUILD_SECTIONS,
  'armory-art', 'auction-art', 'inventory-art', 'profession-art', 'talent-art', 'wow-art',
]

// Same shape the backend accepts (guildDirectoryModel.js validSlug).
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/

// Old single-guild paths, which were all Holdfast's.
const LEGACY_HOLDFAST_SECTIONS = ['quests', 'members', 'charter', 'ranks', 'intelligence']

export function normalizePathname(pathname) {
  return pathname.replace(/\/+$/, '') || '/'
}

function decodedSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function isGuildSlug(value) {
  return SLUG_PATTERN.test(value) && !RESERVED_TOP_LEVEL_SEGMENTS.includes(value)
}

// A guild page's path: guildHref('holdfast', '/quests') is '/holdfast/quests'.
export function guildHref(slug, path = '') {
  return `/${encodeURIComponent(slug || HOLDFAST_SLUG)}${path}`
}

// A guild's name before its listing loads: 'iron-vanguard' is 'Iron Vanguard'.
export function guildNameFromSlug(slug) {
  if (slug === HOLDFAST_SLUG) return 'Holdfast'
  return slug.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

// Where an old path lives now, or null when it is not an old path. The query
// string and hash are the caller's to carry over.
export function legacyRedirectPathname(pathname, mode = 'on') {
  const normalized = normalizePathname(pathname)
  if (mode === 'holdfast' && normalized === '/holdfast') return '/'
  if (normalized === '/guildos' || normalized === '/guilds') return '/'
  const guild = normalized.match(/^\/guilds\/([^/]+)$/)
  if (guild) return `/${guild[1]}`
  const [, section, rest = ''] = normalized.match(/^\/([^/]+)(\/.*)?$/) || []
  if (LEGACY_HOLDFAST_SECTIONS.includes(section)) {
    // Only paths that were real pages: /members/:id is the one with a tail.
    if (!rest || (section === 'members' && /^\/[^/]+$/.test(rest))) {
      return `${guildHref(HOLDFAST_SLUG)}/${section}${rest}`
    }
  }
  return null
}

// Where a guild page goes while guild features are off (Features/
// guildFeatures.js), or null when the path is not one. The server answers the
// same paths with a temporary redirect (backend/src/Production/
// legacyRedirects.js hiddenGuildPathname). Holdfast-only keeps the selected
// sections and their legacy paths available.
export function hiddenGuildPathname(pathname, mode = 'off') {
  const normalized = normalizePathname(pathname)
  if (mode === 'holdfast' && (
    normalized === '/join' || normalized === '/holdfast' ||
    HOLDFAST_SECTION_PATH.test(normalized) ||
    HOLDFAST_SECTION_PATH.test(legacyRedirectPathname(normalized))
  )) return null
  if (['/guildos', '/intelligence', '/holdfast/intelligence'].includes(normalized)) return '/dashboard'
  if (['/guilds', '/register', '/join', '/holdfast'].includes(normalized)) return '/'
  if (/^\/(guilds|holdfast)\/.+/.test(normalized)) return '/'
  return legacyRedirectPathname(normalized) ? '/' : null
}

export const WORKSPACE_HOME = '/dashboard/dungeons'
const DASHBOARD_SECTIONS = ['auctions', 'characters', 'combat', 'dungeons', 'sync']
const WORKSPACE_ALIASES = {
  '/dashboard/professions': { section: 'characters', view: 'professions' },
  '/dashboard/farming': { section: 'map', view: 'drops' },
  '/dashboard/gathering': { section: 'map', view: 'gathering' },
  '/dashboard/account': { section: 'sync', view: 'account' },
  '/account': { section: 'sync', view: 'account' },
  '/download': { section: 'sync', view: 'sync', anchor: '#install' },
}

export function workspaceEntry(pathname, hash = '') {
  if (pathname !== '/dashboard' && pathname !== '/dashboard/overview') return null
  if (hash === '#player-setup') return '/dashboard/sync'
  if (hash === '#gw-your-characters') return '/dashboard/characters'
  if (hash === '#gw-community') return '/map'
  return WORKSPACE_HOME
}

// The guild page a matched route shows, or null. With every guild feature on
// that is any guild's page, with /join opening over Holdfast's home.
// Holdfast-only, the root is Holdfast and only its listed sections are shown.
export function guildRouteFor(route, mode) {
  if (mode === 'off' || !route) return null
  if (route.name === 'join') return { name: 'guild', slug: HOLDFAST_SLUG, section: 'join' }
  if (mode === 'holdfast') {
    if (route.name === 'directory') return { name: 'guild', slug: HOLDFAST_SLUG, section: 'home' }
    return route.name === 'guild' && route.slug === HOLDFAST_SLUG && HOLDFAST_SECTIONS.has(route.section) ? route : null
  }
  return route.name === 'guild' ? route : null
}

// Where a signed-in player's page opens instead, or null: the site's own
// pages a player uses open inside the dashboard. The front page does only
// while it is Guildweaver's landing page.
export function signedInHome(pathname, mode) {
  return pathname === '/' && mode === 'off' ? WORKSPACE_HOME : null
}

// What a pathname shows: { name, ...params }, or null for not found.
//   platform pages: { name: 'directory' | 'register' | 'items' | ... }
//   dashboard:      { name: 'dashboard', section }
//   guild pages:    { name: 'guild', slug, section, memberId? }
// The front page is 'directory' here; App shows the landing page instead
// while guild features are off.
export function matchRoute(pathname) {
  const normalized = normalizePathname(pathname)
  if (normalized === '/') return { name: 'directory' }
  if (normalized === '/map') return { name: 'dashboard', section: 'map' }
  if (normalized === '/guildweaver') return { name: 'dashboard', section: 'about' }
  if (workspaceEntry(normalized)) return { name: 'dashboard', section: 'dungeons' }
  if (Object.hasOwn(WORKSPACE_ALIASES, normalized)) return { name: 'dashboard', ...WORKSPACE_ALIASES[normalized] }

  const dashboard = normalized.match(/^\/dashboard(?:\/([^/]+))?$/)
  if (dashboard) {
    const section = dashboard[1]
    return DASHBOARD_SECTIONS.includes(section) ? { name: 'dashboard', section } : null
  }

  const platform = {
    '/register': 'register',
    '/join': 'join',
    '/guildweaver/connect': 'guildweaver-connect',
    '/privacy': 'privacy',
    '/admin': 'admin',
    '/admin/guildweaver': 'admin-guildweaver',
  }[normalized]
  if (platform) return { name: platform }

  // The Dungeon Content Studio: the list, and one dungeon by instance ID.
  const studio = normalized.match(/^\/admin\/dungeons(?:\/(\d{1,9}))?$/)
  if (studio) return { name: 'admin-dungeons', instanceId: studio[1] ? Number(studio[1]) : null }

  const item = normalized.match(/^\/items(?:\/(\d+))?$/)
  if (item) return { name: 'dashboard', section: 'items', itemId: item[1] || null }

  const segments = normalized.slice(1).split('/')
  const slug = segments[0]
  if (!isGuildSlug(slug)) return null

  if (segments.length === 1) return { name: 'guild', slug, section: 'home' }
  const section = segments[1]
  if (!GUILD_SECTIONS.includes(section)) return null
  if (segments.length === 2) return { name: 'guild', slug, section }
  if (section === 'members' && segments.length === 3 && segments[2]) {
    return { name: 'guild', slug, section: 'member', memberId: decodedSegment(segments[2]) }
  }
  return null
}

// The guild whose pages a pathname is in, or null on platform pages.
export function guildSlugFromPathname(pathname) {
  const route = matchRoute(pathname)
  return route?.name === 'guild' ? route.slug : null
}
