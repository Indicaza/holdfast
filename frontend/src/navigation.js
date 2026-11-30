import { HOLDFAST_SLUG, guildHref } from './routing.js'

// The site has two navbars (Home/Navbar): the platform's, on Guildweaver's
// own pages, and a guild's, on every page under /:slug (only while guild
// features are on).

// The solo site: the player's dashboard, the resource map and the download. Everything else a
// player needs lives in the dashboard or the avatar menu.
export const soloNavigationLinks = [
  { label: 'Dashboard', href: '/dashboard' },
  { label: 'Map', href: '/map' },
  { label: 'Download', href: '/download' },
]

// The platform navbar while guild features are on.
export const platformNavigationLinks = [
  { label: 'Download', href: '/download' },
  { label: 'Dashboard', href: '/dashboard' },
  { label: 'Map', href: '/map' },
  { label: 'Find guilds', href: '/' },
  { label: 'Item catalog', href: '/items' },
]

export function primaryNavigationLinks(guildFeatures) {
  return guildFeatures ? platformNavigationLinks : soloNavigationLinks
}

export const signInNavigationLabel = 'Sign in'

// A guild's pages. Quests, members and intelligence are for its members, so
// a signed-out visitor sees the public pages only.
export function guildNavigationLinks(slug, authenticated) {
  const base = guildHref(slug)
  return [
    { label: 'Home', href: base, exact: true },
    ...(authenticated ? [{ label: 'Quests', href: `${base}/quests` }, { label: 'Members', href: `${base}/members` }] : []),
    { label: 'Charter', href: `${base}/charter` },
    { label: 'Ranks', href: `${base}/ranks` },
    ...(authenticated ? [{ label: 'Intelligence', href: `${base}/intelligence` }] : []),
  ]
}

export function holdfastNavigationLinks(member) {
  const [, ...links] = guildNavigationLinks('holdfast', member)
  return [{ label: 'Home', href: '/', exact: true }, ...links.filter((link) => link.label !== 'Intelligence')]
}

// The way from Holdfast's homepage into the app.
export const guildweaverLink = { label: 'Guildweaver', href: '/dashboard' }

// The way from the app back to the site: Holdfast's home where the mode has
// one, otherwise Guildweaver's landing page.
export function siteHomeLink(mode) {
  if (mode === 'off') return { label: 'Back to site', href: '/' }
  return { label: 'Holdfast', href: mode === 'holdfast' ? '/' : guildHref(HOLDFAST_SLUG) }
}

// "My guild →" on platform pages, for a player signed in to a guild.
export function myGuildLink(memberGuild) {
  return memberGuild?.slug ? { label: 'My guild', href: guildHref(memberGuild.slug) } : null
}

// The avatar menu links the player's consolidated views. Its buttons are all
// one size, so labels are short and about the same length. icon names one of
// the menu's icons (Home/Navbar).
export const playerMenuLinks = [
  { label: 'Characters', href: '/dashboard/characters', icon: 'characters' },
  { label: 'Settings', href: '/dashboard/sync', icon: 'settings' },
  { label: 'Account', href: '/account', icon: 'account' },
]

// The avatar menu. With guild features on it also links the player's profile
// and guild (profiles live in the player's own guild). Administrative tools
// appear only for administrators, after the player's own links.
export function accountMenuLinks(memberGuild, { guildFeatures = false, admin = false } = {}) {
  return [
    ...playerMenuLinks,
    ...(guildFeatures && memberGuild?.slug ? [{ label: 'Profile', href: `${guildHref(memberGuild.slug)}/members/me`, icon: 'profile' }] : []),
    ...(guildFeatures && memberGuild?.slug ? [{ label: 'My guild', href: guildHref(memberGuild.slug), icon: 'guild' }] : []),
    ...(admin ? [{ label: 'Console', href: '/admin/guildweaver', icon: 'console' }] : []),
  ]
}

// The name a player goes by on Guildweaver: their Discord display name.
// A guild nickname belongs to a guild's pages, not the solo site.
export function playerDisplayName(user, { guildFeatures = false } = {}) {
  return (guildFeatures ? user?.guildNickname : null) || user?.globalName || user?.username || 'Player'
}

// Whether a navbar link is the page showing. Section links stay lit on their
// sub-pages (a member profile lights Members); a guild's Home, the directory
// and exact links only on themselves.
export function isActiveLink(pathname, link) {
  if (link.exact || link.href === '/') return pathname === link.href
  return pathname === link.href || pathname.startsWith(`${link.href}/`)
}
