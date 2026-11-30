import { useCallback, useEffect, useMemo, useState } from 'react'

import { signInReturnTo } from '../Auth/returnTo.js'
import { useSession } from '../Auth/sessionContext.js'
import { PublicDataContext } from '../Api/publicData.js'
import AccountPage from '../Account/Account.jsx'
import '../Account/Account.css'
import { Button } from '../DesignSystem/index.js'
import { guildFeaturesEnabled, guildFeaturesMode } from '../Features/guildFeatures.js'
import '../Guildweaver/GuildweaverConnect.css'
import Navbar, { AccountMenu } from '../Home/Navbar/Navbar.jsx'
import CharacterProfileModal from '../Intelligence/CharacterProfileModal.jsx'
import { useCharacterParam } from '../Intelligence/useCharacterParam.js'
import { useLiveUpdates } from '../Live/liveUpdatesContext.js'
import { useLiveResource } from '../Live/useLiveResource.js'
import { navigate } from '../Navigation/navigation.js'
import PageLoading from '../PageLoading/PageLoading.jsx'
import PageShell from '../PageShell/PageShell.jsx'
import { accountMenuLinks, siteHomeLink } from '../navigation.js'
import CommandPalette from './CommandPalette.jsx'
import GuestPrompt from './GuestPrompt.jsx'
import PlayerCharacters from './PlayerCharacters.jsx'
import PlayerAuctions from '../Market/PlayerAuctions.jsx'
import { journalFillsPage } from './Dungeons/atlasModel.js'
import PlayerDungeons from './PlayerDungeons.jsx'
import PlayerFarming from './PlayerFarming.jsx'
import PlayerGathering from './PlayerGathering.jsx'
import PlayerMap from './PlayerMap.jsx'
import PlayerOverview from './PlayerOverview.jsx'
import PlayerProfessions from './PlayerProfessions.jsx'
import PlayerShell from './PlayerShell.jsx'
import PlayerSync from './PlayerSync.jsx'
import {
  ALL_SERVERS,
  DASHBOARD_VIEWS,
  GUEST_SECTION,
  MAP_VIEW,
  PLAYER_TOPICS,
  dashboardHref,
  guestRedirect,
  guestViews,
  readServerParam,
  relativeTime,
  resolveServer,
  serverParamValue,
  storeServer,
  storedServer,
  withServer,
} from './playerModel.js'
import { Icon, SkeletonRows, Tip } from './ui.jsx'
import './Player.css'
import './PlayerApp.css'

// Whether anyone is signed in is unknown: say so, and load nothing.
function ConnectionProblem({ session }) {
  return (
    <>
      <Navbar variant="platform" />
      <PageShell eyebrow="Guildweaver" title="Connection problem" intro="Guildweaver could not check your session. Try again in a moment." centered compact>
        <div className="player-signed-out">
          <Button variant="primary" size="lg" onClick={() => session.refresh()}>Retry connection</Button>
        </div>
      </PageShell>
    </>
  )
}

// In the toolbar's account place for a guest: back to the site, and sign in
// (which returns to this page).
function GuestAccount({ session }) {
  const home = siteHomeLink(guildFeaturesMode)
  return (
    <>
      <a className="gw-btn gw-btn--sm" href={home.href}>{home.label}</a>
      <button type="button" className="gw-btn gw-btn--primary gw-btn--sm" aria-label="Sign in with Discord" onClick={() => session.signIn(signInReturnTo())}>Sign in</button>
    </>
  )
}

// A guest's section: the tool itself once it reads public data
// (Api/publicData.js). Any other reads APIs that need a session, so it never
// mounts: a way to sign in takes its place.
function GuestSection({ view, queryString }) {
  if (view.id === 'dungeons') return <PlayerDungeons server="" queryString={queryString} />
  if (view.id === 'map') return <PlayerMap queryString={queryString} />
  if (view.id === 'auctions') {
    const server = new URLSearchParams(queryString).get('server')
    return <PlayerAuctions server={server === 'all' ? '' : server || ''} queryString={queryString} />
  }
  if (view.id === 'farming') {
    const params = new URLSearchParams(queryString)
    const map = new URLSearchParams()
    for (const key of ['zone', 'discipline', 'item', 'source', 'q']) {
      if (params.has(key)) map.set(key, params.get(key))
    }
    return <GuestPrompt title={view.label} icon={view.icon}>Browse community gathering and loot in the <a className="gw-link" href={map.size ? `/map?${map}` : '/map'}>World Atlas</a>. Sign in to use the full drop-rate browser.</GuestPrompt>
  }
  return <GuestPrompt title={view.label} icon={view.icon}>{view.description}. Sign in to open it.</GuestPrompt>
}

function ServerPicker({ servers, server, onChange }) {
  return (
    <label className="gw-server">
      <span className="gw-server__label">Server</span>
      <select aria-label="Server" value={server} onChange={(event) => onChange(event.target.value)} disabled={!servers.length}>
        <option value="">All servers</option>
        {servers.map((entry) => <option key={entry.key} value={entry.key}>{entry.label} ({entry.characterCount})</option>)}
      </select>
      <Icon name="sort" size={14} />
    </label>
  )
}

function SyncStatus({ sync, ready, paused, server, collapsed }) {
  if (!ready) return null
  const lastSync = sync?.lastUploadAt || sync?.lastCharacterAt
  const headline = lastSync ? `Synced ${relativeTime(lastSync)}` : 'Not synced yet'
  const detail = paused ? 'Live updates paused' : sync?.connectedDevices ? `${sync.connectedDevices} device${sync.connectedDevices === 1 ? '' : 's'} connected` : 'No device connected'
  return (
    <Tip label={`${headline} · ${detail}`} side="right" disabled={!collapsed}>
      <a className="gw-sync" href={dashboardHref('sync', server)} aria-label={`${headline}. ${detail}. Open devices and sync`}>
        <span className={`gw-dot gw-dot--${sync?.state || 'unknown'}`} aria-hidden="true" />
        <span className="gw-sync__copy" aria-hidden="true">
          <strong>{headline}</strong>
          <small>{detail}</small>
        </span>
      </a>
    </Tip>
  )
}

// The avatar menu: the account, guild links (with guild features on) and
// admin tools. The dashboard's own pages are in the sidebar, not repeated.
function Account({ session }) {
  const links = [
    { label: 'Account', href: '/dashboard/account' },
    ...accountMenuLinks(session.guild, { guildFeatures: guildFeaturesEnabled, admin: session.hasPermission('site.admin') })
      .filter((link) => !link.href.startsWith('/dashboard') && link.href !== '/account'),
  ]
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/'
  return (
    <div className="gw-account">
      <AccountMenu user={session.user} links={links} pathname={pathname} onSignOut={session.signOut} />
    </div>
  )
}

// The server in the URL, following Back/Forward.
function useServerParam() {
  const [requested, setRequested] = useState(() => readServerParam())
  useEffect(() => {
    const sync = () => setRequested(readServerParam())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])
  return requested
}

function useStoredFlag(key) {
  const [value, setValue] = useState(() => {
    try {
      return window.localStorage.getItem(key) === 'collapsed'
    } catch {
      return false
    }
  })
  useEffect(() => {
    try {
      window.localStorage.setItem(key, value ? 'collapsed' : 'expanded')
    } catch {
      // Remembering the sidebar is a convenience.
    }
  }, [key, value])
  return [value, setValue]
}

// [ outside a text field folds the sidebar to its rail and back, on every
// dashboard page.
function useSidebarShortcut(toggle) {
  useEffect(() => {
    function onKeyDown(event) {
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName))
      if (event.key !== '[' || typing || event.metaKey || event.ctrlKey || event.altKey) return
      event.preventDefault()
      toggle()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [toggle])
}

// ⌘K / Ctrl+K anywhere, or / outside a text field, opens search.
function useSearchShortcut(open) {
  useEffect(() => {
    function onKeyDown(event) {
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName))
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        open()
      } else if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        open()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])
}

export default function PlayerDashboard({ section = 'overview', queryString = '' }) {
  const live = useLiveUpdates()
  const session = useSession()
  const guest = session.status === 'ready' && !session.authenticated
  const userId = session.authenticated ? session.user?.id || '' : ''
  const overview = useLiveResource('/api/player/overview', { topics: PLAYER_TOPICS, enabled: session.authenticated })
  const servers = useMemo(() => overview.data?.servers || [], [overview.data])
  const requested = useServerParam()
  const ready = overview.status === 'ready'
  const server = ready ? resolveServer({ requested, stored: storedServer(userId), servers }) : (requested === ALL_SERVERS ? '' : requested)
  // The URL always names the server shown ("all" for all servers) once the
  // player has servers.
  const urlServer = servers.length ? serverParamValue(server) : server
  const [mobileOpen, setMobileOpen] = useState(false)
  const [collapsed, setCollapsed] = useStoredFlag('guildweaver:dashboard:rail')
  const toggleCollapsed = useCallback(() => setCollapsed((value) => !value), [setCollapsed])
  useSidebarShortcut(toggleCollapsed)
  const [searchOpen, setSearchOpen] = useState(false)
  const openSearch = useCallback(() => setSearchOpen(true), [])
  const closeSearch = useCallback(() => setSearchOpen(false), [])
  const [characterParam, openCharacterParam] = useCharacterParam()
  // On Dungeons and the map, ?character= is the character the page is
  // for (filters, wishlist, the dungeon modal), not an open armory: there
  // the armory opens only when asked for (search), and never by a link.
  const characterIsPageState = section === 'dungeons' || section === 'map'
  const [armoryOnPage, setArmoryOnPage] = useState({ section: '', id: '' })
  const characterId = characterIsPageState ? (armoryOnPage.section === section ? armoryOnPage.id : '') : characterParam
  const openCharacter = useCallback((id) => {
    if (characterIsPageState) setArmoryOnPage({ section, id })
    else openCharacterParam(id)
  }, [characterIsPageState, section, openCharacterParam])
  // On the map, a resource picked in search opens over the map.
  const [mapRequest, setMapRequest] = useState(null)
  const openOnMap = useCallback((source) => setMapRequest({ ...source }), [])
  useEffect(() => { if (section !== 'map') setMapRequest(null) }, [section])
  useSearchShortcut(session.authenticated ? openSearch : noop)

  useEffect(() => {
    const target = guest ? guestRedirect(section, window.location) : null
    if (target) navigate(target, { replace: true })
  }, [guest, section])

  // Once the player's servers are known, the URL names the server shown: the
  // remembered or most recent one, or "all" when that was chosen.
  useEffect(() => {
    if (!ready || urlServer === requested) return
    window.history.replaceState(null, '', withServer(`${window.location.pathname}${window.location.search}${window.location.hash}`, urlServer))
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, [ready, urlServer, requested])

  // The choice is remembered, "All servers" included.
  function changeServer(next) {
    storeServer(userId, serverParamValue(next))
    navigate(withServer(`${window.location.pathname}${window.location.search}${window.location.hash}`, serverParamValue(next)), { preserveScroll: true })
  }

  // The map sits with the community tools, after Drop rates.
  const views = useMemo(() => {
    const linked = DASHBOARD_VIEWS.map((view) => ({ ...view, href: dashboardHref(view.id, urlServer) }))
    const at = linked.findIndex((view) => view.id === 'farming') + 1
    return [...linked.slice(0, at), MAP_VIEW, ...linked.slice(at)]
  }, [urlServer])
  const characters = useMemo(() => overview.data?.characters || [], [overview.data])

  if (session.status === 'loading') return <PageLoading label="Checking your session…" />
  if (session.status === 'error') return <ConnectionProblem session={session} />
  if (guest) {
    const shown = guestViews(views)
    const view = shown.find((entry) => entry.id === section) || shown.find((entry) => entry.id === GUEST_SECTION)
    return (
      <PlayerShell
        views={shown}
        activeView={view.id}
        title={view.label}
        account={<GuestAccount session={session} />}
        collapsed={collapsed}
        mobileOpen={mobileOpen}
        onToggleCollapsed={toggleCollapsed}
        onToggleMobile={setMobileOpen}
        fill={view.id === 'map' || view.id === 'auctions' || (view.id === 'dungeons' && journalFillsPage(queryString))}
      >
        <PublicDataContext.Provider value={true}><GuestSection view={view} queryString={queryString} /></PublicDataContext.Provider>
      </PlayerShell>
    )
  }

  const current = views.find((view) => view.id === section) || views[0]
  const expired = overview.error?.status === 401
  const paused = live.status === 'offline' || live.status === 'reconnecting'

  return (
    <>
      <PlayerShell
        views={views}
        activeView={current.id}
        title={current.label}
        serverPicker={<ServerPicker servers={servers} server={server} onChange={changeServer} />}
        syncStatus={<SyncStatus sync={overview.data?.sync} ready={ready} paused={paused} server={server} collapsed={collapsed} />}
        account={<Account session={session} />}
        collapsed={collapsed}
        mobileOpen={mobileOpen}
        onToggleCollapsed={toggleCollapsed}
        onToggleMobile={setMobileOpen}
        onOpenSearch={openSearch}
        fill={current.id === 'map' || current.id === 'auctions' || (current.id === 'dungeons' && journalFillsPage(queryString))}
      >
        {overview.status === 'loading' ? <SkeletonRows rows={8} label="Loading your dashboard" /> : null}
        {overview.status === 'error' || overview.status === 'missing' ? (
          <div className="gw-callout gw-callout--warning" role="alert">
            <div>
              <strong>{expired ? 'Your session has ended.' : 'Your dashboard could not be loaded.'}</strong>
              <p>{expired ? 'Sign in again to keep going.' : 'Guildweaver did not answer. Your data is safe; try again in a moment.'}</p>
            </div>
            <button type="button" className="gw-btn gw-btn--primary gw-btn--sm" onClick={() => (expired ? session.signIn(signInReturnTo()) : window.location.reload())}>
              {expired ? 'Sign in with Discord' : 'Try again'}
            </button>
          </div>
        ) : null}
        {ready ? (
          <>
            {section === 'overview' ? <PlayerOverview data={overview.data} server={server} onOpenCharacter={openCharacter} /> : null}
            {section === 'farming' ? <PlayerFarming server={server} queryString={queryString} /> : null}
            {section === 'auctions' ? <PlayerAuctions server={server} queryString={queryString} characters={characters} /> : null}
            {section === 'map' ? <PlayerMap queryString={queryString} openRequest={mapRequest} server={server} characters={characters} /> : null}
            {section === 'characters' ? <PlayerCharacters server={server} servers={servers} onOpenCharacter={openCharacter} /> : null}
            {section === 'professions' ? <PlayerProfessions server={server} onOpenCharacter={openCharacter} /> : null}
            {section === 'gathering' ? <PlayerGathering server={server} /> : null}
            {section === 'dungeons' ? <PlayerDungeons server={server} queryString={queryString} characters={characters} /> : null}
            {section === 'sync' ? <PlayerSync data={overview.data} onChanged={overview.mutate} /> : null}
            {section === 'account' ? <AccountPage embedded /> : null}
          </>
        ) : null}
      </PlayerShell>
      <CommandPalette open={searchOpen} onClose={closeSearch} characters={characters} views={views} onOpenCharacter={openCharacter} onOpenSource={section === 'map' ? openOnMap : undefined} />
      <CharacterProfileModal apiBase="/api/player/characters" appearance="app" characterId={characterId} onClose={() => openCharacter('')} />
    </>
  )
}

function noop() {}
