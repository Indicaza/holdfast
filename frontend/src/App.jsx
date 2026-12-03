import { lazy, Suspense, useEffect, useState, useTransition } from 'react'
import Navbar from './Home/Navbar/Navbar.jsx'
import { interceptLinkClicks, subscribeLocation } from './Navigation/navigation.js'
import RouteProgress from './Navigation/RouteProgress.jsx'
import ResourceCacheSync from './Api/ResourceCacheSync.jsx'
import AuthResultModal from './Auth/AuthResultModal.jsx'
import { useSession } from './Auth/sessionContext.js'
import GuildProvider from './Guild/GuildProvider.jsx'
import { useGuild } from './Guild/guildContext.js'
import Home from './Home/Home.jsx'
import PageLoading from './PageLoading/PageLoading.jsx'
import { DASHBOARD_VIEWS } from './Player/playerModel.js'
import SEO from './SEO/SEO.jsx'
import { guildFeaturesEnabled, guildFeaturesMode, holdfastOnly } from './Features/guildFeatures.js'
import {
  HOLDFAST_SLUG,
  guildNameFromSlug,
  guildRouteFor,
  hiddenGuildPathname,
  legacyRedirectPathname,
  matchRoute,
  normalizePathname,
  signedInHome,
  workspaceEntry,
} from './routing.js'

const Admin = lazy(() => import('./Admin/Admin.jsx'))
const GuildweaverAdmin = lazy(() => import('./Admin/GuildweaverAdmin.jsx'))
const DungeonStudio = lazy(() => import('./Admin/DungeonStudio/DungeonStudioPage.jsx'))
const Charter = lazy(() => import('./Charter/Charter.jsx'))
const GuildIntelligence = lazy(() => import('./Intelligence/GuildIntelligence.jsx'))
const GuildweaverConnect = lazy(() => import('./Guildweaver/GuildweaverConnect.jsx'))
const GuildBrowser = lazy(() => import('./Guilds/GuildBrowser.jsx'))
const GuildPage = lazy(() => import('./Guilds/GuildPage.jsx'))
const RegisterGuild = lazy(() => import('./Guilds/RegisterGuild.jsx'))
const Join = lazy(() => import('./Join/Join.jsx'))
const Landing = lazy(() => import('./Landing/Landing.jsx'))
const MemberProfile = lazy(() => import('./Members/MemberProfile.jsx'))
const Members = lazy(() => import('./Members/Members.jsx'))
const PlayerDashboard = lazy(() => import('./Player/PlayerDashboard.jsx'))
const NotFound = lazy(() => import('./NotFound/NotFound.jsx'))
const Privacy = lazy(() => import('./Privacy/Privacy.jsx'))
const Quests = lazy(() => import('./Quests/Quests.jsx'))
const Ranks = lazy(() => import('./Ranks/Ranks.jsx'))

const defaultRobots =
  'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1'

const workspaceViews = Object.fromEntries(DASHBOARD_VIEWS.map((view) => [view.id, view]))

// The front page: Guildweaver's landing page, or the guild directory while
// guild features are on.
const landingPage = {
  component: Landing,
  title: 'Guildweaver | Your WoW Forever characters, synced',
  description: 'Guildweaver syncs your WoW Forever characters, gear, professions and farming to a private dashboard. Free download, Discord sign-in, no guild required.',
  robots: defaultRobots,
  home: true,
}

// Guildweaver's own pages, by matchRoute name.
const platformPages = {
  directory: guildFeaturesEnabled ? {
    component: GuildBrowser,
    title: 'Guildweaver | Find a World of Warcraft Guild',
    description: 'Browse World of Warcraft guilds by faction, realm type, play style and schedule. Verified guilds show real activity synced by the Guildweaver addon.',
    robots: defaultRobots,
    home: true,
    props: (url) => ({ queryString: url.search }),
  } : landingPage,
  dashboard: {
    component: PlayerDashboard,
    title: (route) => `${route.anchor === '#install' ? 'Download Guildweaver' : workspaceViews[route.section].label} | Guildweaver`,
    description: (route) => workspaceViews[route.section].description,
    robots: (route) => ['items', 'about'].includes(route.section) ? defaultRobots : 'noindex,nofollow',
    props: (url, route) => ({ section: route.section, aliasView: route.view, itemId: route.itemId, queryString: url.search, hash: url.hash || route.anchor }),
    key: () => 'dashboard',
    // Holdfast's navbar stays mounted above the app; elsewhere the app's own
    // frame is the only one.
    navbar: holdfastOnly,
  },
  register: {
    component: RegisterGuild,
    title: 'Register Your Guild | Guildweaver',
    description: 'List your World of Warcraft guild on Guildweaver: be found by faction, realm and play style, show verified activity and recruit through Discord.',
    robots: defaultRobots,
  },
  'guildweaver-connect': {
    component: GuildweaverConnect,
    title: 'Connect Guildweaver | Guildweaver',
    description: 'Securely connect Guildweaver Bridge to your member profile.',
    robots: 'noindex,nofollow',
    // A focused pairing page opened from the bridge: no site chrome.
    navbar: false,
  },
  privacy: {
    component: Privacy,
    title: 'Privacy | Guildweaver',
    description: 'What Guildweaver collects, who can see it, and how to disconnect.',
    robots: 'noindex,follow',
  },
  admin: {
    component: Admin,
    title: 'Guild Control Room',
    description: 'Guild administrative control room.',
    robots: 'noindex,nofollow',
  },
  'admin-guildweaver': {
    component: GuildweaverAdmin,
    title: 'Guildweaver Sync Console | Guildweaver',
    description: 'Internal Guildweaver sync payload history and diagnostics.',
    robots: 'noindex,nofollow',
  },
  'admin-dungeons': {
    component: DungeonStudio,
    title: 'Dungeon Content Studio | Guildweaver',
    description: 'Editorial content for the Dungeon Journal.',
    robots: 'noindex,nofollow',
    props: (url, route) => ({ instanceId: route.instanceId }),
  },
}

// A guild's pages, by section. Holdfast keeps its long-standing titles; other
// guilds get theirs from their name.
const guildPages = {
  home: {
    component: Home,
    title: (name, holdfast) => (holdfast ? 'Holdfast | Alliance WoW Forever Guild' : `${name} | Guildweaver`),
    description: (name, holdfast, guild) => (holdfast
      ? 'Holdfast is an Alliance guild for WoW Forever focused on organized PvE, PvP, mentorship, shared prosperity, and a durable long-term community.'
      : guild?.tagline || `${name} on Guildweaver: who they are, what they play and how to join.`),
    robots: defaultRobots,
    organization: true,
  },
  quests: {
    component: Quests,
    title: (name, holdfast) => (holdfast ? 'Holdfast Quests | Alliance WoW Forever Guild' : `Quests | ${name}`),
    description: (name) => `${name} member quest board for guild objectives, assignments, and rewards.`,
    robots: 'noindex,nofollow',
  },
  members: {
    component: Members,
    title: (name) => `Members | ${name}`,
    description: (name) => `Browse the ${name} member directory.`,
    robots: 'noindex,nofollow',
  },
  member: {
    component: MemberProfile,
    title: (name) => `Member Profile | ${name}`,
    description: (name) => `View a ${name} member profile and service record.`,
    robots: 'noindex,nofollow',
    props: (url, route) => ({ memberId: route.memberId }),
  },
  intelligence: {
    component: GuildIntelligence,
    title: (name) => `GuildOS | ${name}`,
    description: (name) => `${name} GuildOS for synced characters, roster intelligence, crafting knowledge, and guild operations.`,
    robots: 'noindex,nofollow',
  },
  charter: {
    component: Charter,
    title: (name, holdfast) => (holdfast ? 'Holdfast Charter | Alliance WoW Forever Guild' : `Charter | ${name}`),
    description: (name, holdfast) => (holdfast
      ? 'Read the Holdfast charter: service-based leadership, high standards without elitism, shared prosperity, mentorship, and a guild built to endure.'
      : `Read the ${name} charter.`),
    robots: defaultRobots,
  },
  ranks: {
    component: Ranks,
    title: (name) => `Ranks & Roles | ${name}`,
    description: (name) => `Learn how ${name} ranks, Reputation, promotion, and guild roles work.`,
    robots: defaultRobots,
  },
  about: {
    component: GuildPage,
    title: (name) => `${name} | Guildweaver`,
    description: (name) => `${name} on Guildweaver: recruiting needs, schedule, verified roster activity and sister guilds.`,
    robots: defaultRobots,
    props: (url, route) => ({ slug: route.slug }),
  },
  join: {
    component: Join,
    title: () => 'Join Holdfast | Alliance WoW Forever Guild',
    description: () => 'Join Holdfast through Discord and create your Holdfast member profile.',
    robots: defaultRobots,
  },
}

const notFoundPage = {
  component: NotFound,
  title: 'Page Not Found | Guildweaver',
  description: 'The requested page could not be found.',
  robots: 'noindex,nofollow',
}

function GuildRoute({ page, route, url, path }) {
  const { guild, status } = useGuild()
  const holdfast = route.slug === HOLDFAST_SLUG
  const name = guild?.name || guildNameFromSlug(route.slug)
  const missing = status === 'missing'
  const shown = missing ? notFoundPage : page
  const Page = shown.component

  return (
    <>
      <SEO
        title={missing ? notFoundPage.title : page.title(name, holdfast, guild)}
        description={missing ? notFoundPage.description : page.description(name, holdfast, guild)}
        path={path}
        robots={shown.robots}
        organization={!missing && page.organization ? name : null}
      />
      {/* A slug no guild has is a missing page, not a guild. */}
      <Navbar variant={missing ? 'platform' : 'guild'} />
      <Suspense fallback={<PageLoading />}>
        <Page key={path} {...(missing ? {} : page.props?.(url, route) || {})} />
      </Suspense>
    </>
  )
}

function App() {
  const session = useSession()
  // Follow client-side navigation in a transition: React keeps the current
  // page on screen while the next page's code loads, instead of falling back
  // to the loading screen. Links no longer reload the page.
  const [href, setHref] = useState(() => window.location.href)
  const [navigating, startNavigation] = useTransition()
  useEffect(() => subscribeLocation(() => startNavigation(() => setHref(window.location.href))), [])
  useEffect(() => interceptLinkClicks(), [])
  const url = new URL(href)
  const requestedPathname = normalizePathname(url.pathname)
  const hiddenGuildRedirect = guildFeaturesEnabled ? null : hiddenGuildPathname(requestedPathname, guildFeaturesMode)
  const redirectPathname = hiddenGuildRedirect || legacyRedirectPathname(requestedPathname, guildFeaturesMode) || workspaceEntry(requestedPathname, url.hash)
  // Signed in, the app is one frame: the site's own pages a player uses open
  // inside the dashboard instead of a second, marketing-style navbar.
  const signedInTarget = url.searchParams.get('from') === 'workspace' ? null : signedInHome(requestedPathname, guildFeaturesMode)
  const signedInPathname = session.authenticated ? signedInTarget : null
  // Until the session is known these pages would flash the signed-out
  // version first.
  const awaitingSession = session.status === 'loading' && Boolean(signedInTarget)
  const pathname = redirectPathname || signedInPathname || requestedPathname
  const route = matchRoute(pathname)

  // Old single-guild paths (/quests, /guilds/:slug, ...) move to where they
  // live now, keeping the query string and hash. The server answers them with
  // a redirect in production; this covers dev and links followed in the app.
  // A hidden guild page drops its query string: it belonged to that page.
  useEffect(() => {
    if (!redirectPathname) return
    const current = new URL(window.location.href)
    const kept = hiddenGuildRedirect ? '' : `${current.search}${current.hash}`
    window.history.replaceState(null, '', `${redirectPathname}${kept}`)
    setHref(window.location.href)
  }, [redirectPathname, hiddenGuildRedirect])

  useEffect(() => {
    if (!signedInPathname || redirectPathname) return
    const current = new URL(window.location.href)
    window.history.replaceState(null, '', `${signedInPathname}${current.search}${current.hash}`)
    // The app now follows the new address, so signing out stays on it.
    setHref(window.location.href)
  }, [signedInPathname, redirectPathname])

  // /join opens Holdfast's join flow over Holdfast's home. A guild page that
  // is switched off is a missing page.
  const guildRoute = guildRouteFor(route, guildFeaturesMode)
  const hiddenRoute = !guildFeaturesEnabled && ['guild', 'join', 'register'].includes(route?.name)
  const page = guildRoute ? null : (!hiddenRoute && route && platformPages[route.name]) || notFoundPage
  const pageTitle = typeof page?.title === 'function' ? page.title(route) : page?.title
  const Page = page?.component

  return (
    <>
      {guildRoute ? (
        // Keyed by slug: moving between guilds starts from a fresh listing.
        <GuildProvider key={guildRoute.slug} slug={guildRoute.slug}>
          <GuildRoute page={guildPages[guildRoute.section]} route={guildRoute} url={url} path={pathname} />
        </GuildProvider>
      ) : (
        <>
          <SEO
            title={pageTitle}
            description={typeof page.description === 'function' ? page.description(route) : page.description}
            path={pathname}
            robots={typeof page.robots === 'function' ? page.robots(route) : page.robots}
            home={page.home}
          />

          {/* One navbar per kind of page: it never remounts between pages. */}
          {awaitingSession ? <PageLoading label="Checking your session…" /> : (
            <>
              {page.navbar === false ? null : <Navbar variant="platform" />}

              <Suspense fallback={<PageLoading />}>
                <Page key={page.key?.() || pathname} {...(page.props?.(url, route) || {})} />
              </Suspense>
            </>
          )}
        </>
      )}

      {/* Fixed under the navbar; kept out of the navbar + page sibling pair
          that full-bleed pages are styled by (index.css). */}
      <RouteProgress active={navigating} />

      <AuthResultModal />
      <ResourceCacheSync />
    </>
  )
}

export default App
