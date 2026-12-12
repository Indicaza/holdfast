import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'

import { signInReturnTo } from '../Auth/returnTo.js'
import { useSession } from '../Auth/sessionContext.js'
import { PublicDataContext } from '../Api/publicData.js'
import { Button } from '../DesignSystem/index.js'
import { guildFeaturesEnabled, guildFeaturesMode, holdfastOnly } from '../Features/guildFeatures.js'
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
import { matchRoute } from '../routing.js'
import { ActiveCharacterContext, mainFirst, useActiveCharacterState } from './activeCharacter.js'
import CharacterPicker, { GuestSelectors } from './CharacterPicker.jsx'
import CommandPalette, { SearchTrigger } from './CommandPalette.jsx'
import GuestPrompt from './GuestPrompt.jsx'
import PlayerCharacters from './PlayerCharacters.jsx'
import PlayerAuctions from '../Market/PlayerAuctions.jsx'
import { journalFillsPage } from './Dungeons/atlasModel.js'
import PlayerDungeons from './PlayerDungeons.jsx'
import PlayerFarming from './PlayerFarming.jsx'
import PlayerGathering from './PlayerGathering.jsx'
import PlayerMap from './PlayerMap.jsx'
import PlayerProfessions from './PlayerProfessions.jsx'
import PlayerShell from './PlayerShell.jsx'
import PlayerSync, { InstallPanel } from './PlayerSync.jsx'
import {
  ALL_SERVERS,
  DASHBOARD_VIEWS,
  PLAYER_TOPICS,
  dashboardHref,
  onServerKey,
  readServerParam,
  relativeTime,
  resolveServer,
  serverLabel,
  serverParamValue,
  storeServer,
  storedServer,
  withServer,
} from './playerModel.js'
import { TopTabs } from './TopTabs.jsx'
import { Icon, SkeletonRows, Tip } from './ui.jsx'
import './Player.css'
import './PlayerApp.css'

const AccountPage = lazy(() => import('../Account/Account.jsx'))
const Items = lazy(() => import('../Items/Items.jsx'))
const Guildweaver = lazy(() => import('../Guildweaver/Guildweaver.jsx'))
const CombatLab = lazy(() => import('./CombatLab/CombatLab.jsx'))

const NO_CHARACTERS = Object.freeze([])

const WORKSPACE_TABS = {
  characters: [['roster', 'Characters', 'characters'], ['professions', 'Professions', 'professions']],
  map: [['map', 'Map', 'map'], ['drops', 'Drop rates', 'farming'], ['gathering', 'My gathering', 'gathering']],
  sync: [['sync', 'Downloads & devices', 'sync'], ['account', 'Account & privacy', 'account']],
  combat: [['overview', 'How am I doing', 'combat'], ['history', 'History', 'combat-history'], ['shopping', 'What should I buy', 'combat-shopping'],
    ['simulation', 'Simulation', 'combat-simulation']],
}

function WorkspaceTabs({ tabs, active, server }) {
  return (
    <TopTabs label="Workspace views">
      {tabs.map(([id, label, destination]) => (
        <a key={id} href={dashboardHref(destination, server)} aria-current={active === id ? 'page' : undefined}>{label}</a>
      ))}
    </TopTabs>
  )
}

// Whether anyone is signed in is unknown: say so, and load nothing.
function ConnectionProblem({ session }) {
  return (
    <>
      {holdfastOnly ? null : <Navbar variant="platform" />}
      <PageShell eyebrow="Guildweaver" title="Connection problem" intro="Guildweaver could not check your session. Try again in a moment." centered compact>
        <div className="player-signed-out">
          <Button variant="primary" size="lg" onClick={() => session.refresh()}>Retry connection</Button>
        </div>
      </PageShell>
    </>
  )
}

function GuestAccount({ session }) {
  return <button type="button" className="gw-btn gw-btn--primary gw-btn--sm" onClick={() => session.signIn(signInReturnTo())}>Sign in</button>
}

function ServerPicker({ servers, server, onChange }) {
  return (
    <label className="gw-server gw-recessed">
      <span className="gw-server__label">Server</span>
      <select aria-label="Server" value={server} onChange={(event) => onChange(event.target.value)} disabled={!servers.length}>
        <option value="">All servers</option>
        {servers.map((entry) => <option key={entry.key} value={entry.key}>{entry.label} ({entry.characterCount})</option>)}
      </select>
      <Icon name="sort" size={14} />
    </label>
  )
}

// Holds its place while the overview loads, so the sidebar's foot never
// grows under the pointer once the sync state arrives.
function SyncStatus({ sync, status, paused, server, collapsed }) {
  if (status === 'loading') {
    return (
      <span className="gw-sync gw-sync--pending" aria-hidden="true">
        <span className="gw-dot" />
        <span className="gw-sync__copy">
          <span className="gw-charpick__line" />
          <span className="gw-charpick__line gw-charpick__line--short" />
        </span>
      </span>
    )
  }
  if (status === 'error') {
    return (
      <a className="gw-sync gw-tactile" href={dashboardHref('sync', server)} aria-label="Sync status unavailable. Open devices and sync">
        <span className="gw-dot gw-dot--unknown" aria-hidden="true" />
        <span className="gw-sync__copy" aria-hidden="true">
          <strong>Sync status unavailable</strong>
          <small>Open devices and sync</small>
        </span>
      </a>
    )
  }
  const lastSync = sync?.lastUploadAt || sync?.lastCharacterAt
  const headline = lastSync ? `Synced ${relativeTime(lastSync)}` : 'Not synced yet'
  const detail = paused ? 'Live updates paused' : sync?.connectedDevices ? `${sync.connectedDevices} device${sync.connectedDevices === 1 ? '' : 's'} connected` : 'No device connected'
  return (
    <Tip label={`${headline} · ${detail}`} side="right" disabled={!collapsed}>
      <a className="gw-sync gw-tactile" href={dashboardHref('sync', server)} aria-label={`${headline}. ${detail}. Open devices and sync`}>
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
    { label: 'Account', href: dashboardHref('account'), icon: 'account' },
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

export default function PlayerDashboard({ section = 'dungeons', aliasView = '', itemId = null, queryString = '', hash = '' }) {
  const live = useLiveUpdates()
  const session = useSession()
  const guest = session.status === 'ready' && !session.authenticated
  const userId = session.authenticated ? session.user?.id || '' : ''
  const overview = useLiveResource('/api/player/overview', { topics: PLAYER_TOPICS, enabled: session.authenticated })
  const servers = useMemo(() => session.authenticated ? overview.data?.servers || [] : [], [session.authenticated, overview.data])
  const requested = readServerParam(queryString)
  const ready = session.authenticated && overview.status === 'ready'
  // Choosing a server on a page whose URL does not carry it (the Item
  // Catalog, settings) only remembers it: re-read the remembered one.
  const [, rememberedServer] = useReducer((count) => count + 1, 0)
  const server = ready ? resolveServer({ requested, stored: storedServer(userId), servers }) : (requested === ALL_SERVERS ? '' : requested)
  // The URL always names the server shown ("all" for all servers) once the
  // player has servers.
  const urlServer = servers.length ? serverParamValue(server) : server
  const [mobileOpen, setMobileOpen] = useState(false)
  const [collapsed, setCollapsed] = useStoredFlag('guildweaver:dashboard:rail')
  const toggleCollapsed = useCallback(() => setCollapsed((value) => !value), [setCollapsed])
  useSidebarShortcut(toggleCollapsed)
  const [searchOpen, setSearchOpen] = useState(false)
  const searchTriggerRef = useRef(null)
  const openSearch = useCallback(() => setSearchOpen(true), [])
  const closeSearch = useCallback(() => setSearchOpen(false), [])
  const current = DASHBOARD_VIEWS.find((view) => view.id === section) || DASHBOARD_VIEWS[0]
  const tabs = WORKSPACE_TABS[section]
  const requestedView = aliasView || new URLSearchParams(queryString).get('view')
  const visibleTabs = guest && section === 'map' ? tabs.filter(([id]) => id !== 'drops') : tabs
  const activeTab = visibleTabs?.find(([id]) => id === requestedView)?.[0] || visibleTabs?.[0]?.[0]
  const isMap = section === 'map' && activeTab === 'map'
  const serverScoped = ['dungeons', 'map', 'auctions', 'characters', 'combat'].includes(section)
  const [characterParam, openCharacterParam] = useCharacterParam()
  const characterIsPageState = section === 'dungeons' || isMap
  const [armoryOnPage, setArmoryOnPage] = useState({ section: '', id: '' })
  const characters = useMemo(() => overview.data?.characters || NO_CHARACTERS, [overview.data])
  // On pages where ?character= is the page's character (the dungeons, the
  // map), a deep link's character is the active one until another is chosen.
  const linkedCharacter = characterIsPageState ? new URLSearchParams(queryString).get('character') || '' : ''
  const activeState = useActiveCharacterState({ userId, characters, server, requested: linkedCharacter })
  const chooseCharacter = activeState.select
  const selectCharacter = useCallback((id) => {
    chooseCharacter(id)
    if (characterIsPageState && new URLSearchParams(window.location.search).has('character')) {
      const url = new URL(window.location.href)
      url.searchParams.delete('character')
      navigate(`${url.pathname}${url.search}${url.hash}`, { preserveScroll: true })
    }
  }, [chooseCharacter, characterIsPageState])
  const active = useMemo(() => (userId ? { ...activeState, select: selectCharacter } : activeState), [userId, activeState, selectCharacter])
  // The player's characters with the active one first, for pages that
  // default to the first (the auction house's faction, the map's planner)
  // and for search.
  const activeFirst = useMemo(() => mainFirst(characters, active.character?.id), [characters, active.character])
  const characterId = characterIsPageState ? (armoryOnPage.section === section ? armoryOnPage.id : '') : characterParam
  const openCharacter = useCallback((id) => {
    if (characterIsPageState) setArmoryOnPage({ section, id })
    else openCharacterParam(id)
  }, [characterIsPageState, section, openCharacterParam])

  const cardOrigin = useRef(null)
  function openCharacterFromCard(id, origin) {
    cardOrigin.current = { id, ...origin }
    openCharacter(id)
  }

  const takeCardOrigin = useCallback((id) => {
    const origin = cardOrigin.current
    cardOrigin.current = null
    return origin?.id === id ? origin : null
  }, [])

  const [mapRequest, setMapRequest] = useState(null)
  const openOnMap = useCallback((source) => setMapRequest({ ...source }), [])
  useEffect(() => { if (!isMap) setMapRequest(null) }, [isMap])
  useSearchShortcut(session.status === 'ready' ? openSearch : noop)

  useEffect(() => {
    if (!serverScoped || !ready || urlServer === requested) return
    if (matchRoute(window.location.pathname)?.section !== section || readServerParam() !== requested) return
    window.history.replaceState(window.history.state, '', withServer(`${window.location.pathname}${window.location.search}${window.location.hash}`, urlServer))
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, [section, serverScoped, ready, urlServer, requested])

  useEffect(() => {
    if (['sync', 'characters'].includes(section) && hash && (ready || guest || overview.status === 'error' || overview.status === 'missing')) {
      document.getElementById(hash.slice(1))?.scrollIntoView?.()
    }
  }, [section, hash, ready, guest, overview.status])

  function changeServer(next) {
    storeServer(userId, serverParamValue(next))
    if (!serverScoped && !requested) {
      rememberedServer()
      return
    }
    navigate(withServer(`${window.location.pathname}${window.location.search}${window.location.hash}`, serverParamValue(next)), { preserveScroll: true })
  }

  // Guests see only what they can use. Links to personal pages still open.
  const views = useMemo(() => DASHBOARD_VIEWS.filter((view) => !guest || view.group !== 'personal')
    .map((view) => ({ ...view, href: dashboardHref(view.id, urlServer) })), [guest, urlServer])

  if (session.status === 'loading') return <PageLoading label="Checking your session…" />
  if (session.status === 'error') return <ConnectionProblem session={session} />

  const expired = overview.error?.status === 401
  const paused = live.status === 'offline' || live.status === 'reconnecting'
  const error = session.authenticated && (overview.status === 'error' || overview.status === 'missing')
  const usesOverview = ['auctions', 'dungeons', 'map', 'characters', 'combat'].includes(section) || (section === 'sync' && activeTab === 'sync')
  const publicData = guest || (error && (isMap || ['auctions', 'dungeons'].includes(section)))
  const fill = (publicData || ready) && (isMap || section === 'auctions' || (section === 'dungeons' && journalFillsPage(queryString)))
  // Guests reach downloads through About Guildweaver.
  const guestDownload = guest && section === 'sync' && activeTab === 'sync'
  // Holdfast's navbar already has the way home and the account.
  const home = siteHomeLink(guildFeaturesMode)
  const returnLink = holdfastOnly ? null : {
    label: home.label === 'Holdfast' ? 'Back to Holdfast' : home.label,
    href: guildFeaturesMode === 'off' && !guest ? '/?from=workspace' : home.href,
  }
  let content
  if (section === 'items') content = <Items itemId={itemId} queryString={queryString} />
  else if (section === 'about') content = <Guildweaver hash={hash} />
  else if (section === 'sync' && activeTab === 'account') {
    content = guest ? <GuestPrompt title="Account & privacy" icon="user">Sign in to review your account and privacy settings. <a className="gw-link" href="/privacy">Read the privacy policy</a>.</GuestPrompt> : <AccountPage embedded />
  } else if (guest && section === 'combat') {
    content = <GuestPrompt title="Combat Lab" icon="bolt">Sign in to see how your own characters fight and what to buy next.</GuestPrompt>
  } else if (guest && (section === 'characters' || activeTab === 'gathering')) {
    const gathering = activeTab === 'gathering'
    content = <GuestPrompt title={gathering ? 'My gathering' : activeTab === 'professions' ? 'Your professions' : 'Your characters'}
      icon={gathering ? 'gathering' : 'characters'}>
      {gathering ? 'Sign in to see your own gathering history.' : 'Sign in to see your characters, gear, and professions.'}
    </GuestPrompt>
  } else if (section === 'sync' && (guest || error)) {
    content = <InstallPanel />
  } else if (ready || publicData) {
    if (section === 'dungeons') content = <PlayerDungeons guest={guest} server={publicData ? '' : server} queryString={queryString} characters={publicData ? [] : characters} />
    else if (section === 'combat') content = <CombatLab tab={activeTab} />
    else if (section === 'auctions') content = <PlayerAuctions server={server} queryString={queryString} characters={publicData ? [] : activeFirst} />
    else if (isMap) {
      content = <PlayerMap queryString={queryString} openRequest={mapRequest} openLegacySource={publicData && requestedView === 'drops'} server={publicData ? '' : server} characters={publicData ? [] : activeFirst} />
    } else if (activeTab === 'drops') content = <PlayerFarming server={server} queryString={queryString} />
    else if (activeTab === 'gathering') content = <PlayerGathering server={server} />
    else if (activeTab === 'professions') content = <PlayerProfessions server={server} onOpenCharacter={openCharacter} />
    else if (section === 'characters') content = <PlayerCharacters server={server} onOpenCharacter={openCharacterFromCard} />
    else if (section === 'sync') content = <PlayerSync data={overview.data} onChanged={overview.mutate} />
  }

  const characterStatus = overview.status === 'ready' ? 'ready' : error ? 'error' : 'loading'

  return (
    <ActiveCharacterContext.Provider value={active}>
      <PlayerShell
        views={views}
        activeView={guestDownload ? 'about' : current.id}
        title={guestDownload ? 'Download Guildweaver' : current.label}
        serverPicker={guest ? null : <ServerPicker servers={servers} server={server} onChange={changeServer} />}
        characterPicker={guest ? <GuestSelectors /> : (
          <CharacterPicker status={characterStatus} collapsed={collapsed} serverName={server ? serverLabel(servers, server) : ''} manageHref={dashboardHref('characters', urlServer)} />
        )}
        syncStatus={!guest ? <SyncStatus sync={overview.data?.sync} status={characterStatus} paused={paused} server={server} collapsed={collapsed} /> : null}
        account={holdfastOnly ? null : guest ? <GuestAccount session={session} /> : <Account session={session} />}
        returnLink={returnLink}
        collapsed={collapsed}
        mobileOpen={mobileOpen}
        onToggleCollapsed={toggleCollapsed}
        onToggleMobile={setMobileOpen}
        search={<SearchTrigger ref={searchTriggerRef} open={searchOpen} onOpen={openSearch} />}
        fill={fill}
      >
        {!guest && visibleTabs?.length > 1 ? <WorkspaceTabs tabs={visibleTabs} active={activeTab} server={urlServer} /> : null}
        {usesOverview && !guest && overview.status === 'loading' ? <SkeletonRows rows={6} label="Loading your workspace" /> : null}
        {usesOverview && error ? (
          <div className="gw-callout gw-callout--warning" role="alert">
            <div>
              <strong>{expired ? 'Your session has ended.' : 'Your personal data could not be loaded.'}</strong>
              <p>{expired ? 'Sign in again to keep going.' : 'Try again in a moment.'}</p>
            </div>
            <button type="button" className="gw-btn gw-btn--primary gw-btn--sm" onClick={() => (expired ? session.signIn(signInReturnTo()) : overview.reload())}>
              {expired ? 'Sign in with Discord' : 'Try again'}
            </button>
          </div>
        ) : null}
        <PublicDataContext.Provider value={publicData}>
          <Suspense fallback={<SkeletonRows rows={5} label={`Loading ${current.label}`} />}>{content}</Suspense>
        </PublicDataContext.Provider>
      </PlayerShell>
      {/* Signing in or out starts a new search: none of one's results reach the other. */}
      <CommandPalette
        key={guest ? 'guest' : userId}
        open={searchOpen}
        onClose={closeSearch}
        triggerRef={searchTriggerRef}
        characters={guest ? NO_CHARACTERS : activeFirst}
        views={views}
        publicData={guest}
        onOpenCharacter={openCharacter}
        onOpenSource={isMap ? openOnMap : undefined}
      />
      {!guest && characterId ? (
        <CharacterProfileModal
          apiBase="/api/player/characters"
          appearance="app"
          characterId={characterId}
          initialTab={activeTab === 'professions' ? 'professions' : 'equipment'}
          characters={section === 'characters' ? characters.filter((character) => onServerKey(character, server)) : undefined}
          takeCardOrigin={takeCardOrigin}
          onSelectCharacter={openCharacter}
          onClose={() => openCharacter('')}
        />
      ) : null}
    </ActiveCharacterContext.Provider>
  )
}

function noop() {}
