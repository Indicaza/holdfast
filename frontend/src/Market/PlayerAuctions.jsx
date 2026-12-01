import './AuctionHouse.css'

import { useCallback, useEffect, useMemo, useRef } from 'react'

import { usePublicData } from '../Api/publicData.js'
import { useSession } from '../Auth/sessionContext.js'
import { Icon } from '../Player/ui.jsx'
import { navigate } from '../Navigation/navigation.js'
import AuctionBrowse from './AuctionBrowse.jsx'
import { auctionBack, auctionForward, auctionHistory, goAuction, startAuctionHistory } from './auctionNavigation.js'
import { InspectorLayer } from './ItemInspector.jsx'
import MarketDiagnostics from './MarketDiagnostics.jsx'
import ShoppingLists from './ShoppingLists.jsx'
import { factionForServer, marketChoices } from './marketBrowse.js'
import { auctionHref, collectionText, formatAge, formatDateTime, isBlankState, readAuctionState, storeAuctionQuery, storedAuctionQuery, updatesText } from './marketFormat.js'
import { useInspectors } from './useInspectors.js'
import { useMarketResource, useMarkets } from './useMarket.js'

// The auction houses of the chosen server (its Alliance, Horde and
// Blackwater houses, the player's faction first), then Blizzard's houses.
function HousePicker({ choices, market, onChange }) {
  return (
    <label className="ah-house">
      <span>Market</span>
      <select className="gw-recessed" value={market?.marketKey || ''} onChange={(event) => onChange(event.target.value)} aria-label="Auction house">
        {!market ? <option value="" disabled>Choose an auction house</option> : null}
        {choices.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.markets.map((entry) => <option key={entry.marketKey} value={entry.marketKey}>{entry.label}</option>)}
          </optgroup>
        ))}
      </select>
    </label>
  )
}

// How current the house's data is, and whether it is still being updated. A
// failing or paused source is never hidden.
function HouseFreshness({ market }) {
  if (!market) return null
  const failing = market.provider?.failing
  const paused = updatesText(market.collection)
  const checked = market.lastCheckedAt ? `Updated ${formatAge(market.ageSeconds)}` : 'No data yet'
  const state = paused || (failing ? 'Updates delayed' : market.lastCheckedAt && market.stale ? 'Out of date' : null)
  const title = [market.lastCheckedAt ? `Last updated ${formatDateTime(market.lastCheckedAt)}.` : null,
    state && market.lastCheckedAt ? 'Prices shown are the last ones seen.' : null].filter(Boolean).join(' ')
  const collection = collectionText(market.collection)
  return (
    <div className="ah-fresh" title={title || undefined}>
      <span>{checked}</span>
      {state || collection?.text === 'Collecting' ? (
        <span className={state ? 'ah-status ah-status--warn' : 'ah-status'} title={collection?.text}>
          {state || 'Collecting'}
        </span>
      ) : null}
    </div>
  )
}

// The Auction House: WoW Forever's Browse Auctions window, filling the
// page. One screen: search and categories over the results; items open in
// floating windows with their price levels and history.
export default function PlayerAuctions({ server = '', queryString = '', characters = [] }) {
  const session = useSession()
  const publicData = usePublicData()
  const isAdmin = !publicData && session.hasPermission?.('site.admin') === true
  // Opening the Auction House from the menu returns to the last search.
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current) return
    restored.current = true
    startAuctionHistory()
    if (publicData) return
    const last = storedAuctionQuery()
    if (isBlankState(queryString) && last && !isBlankState(last)) {
      const params = new URLSearchParams(last)
      for (const key of ['item', 'key', 'sel', 'list', 'add']) params.delete(key)
      if (['history', 'diagnostics', 'shopping', 'lists'].includes(params.get('tab'))) params.delete('tab')
      if (server) params.set('server', server)
      navigate(`/dashboard/auctions?${params}`, { replace: true, preserveScroll: true })
    }
  }, [queryString, server, publicData])
  useEffect(() => { if (!publicData) storeAuctionQuery(queryString) }, [queryString, publicData])

  const requested = useMemo(() => readAuctionState(queryString), [queryString])
  const faction = useMemo(() => factionForServer(characters, server), [characters, server])
  const { status, markets, marketKey, market, reload } = useMarkets(requested.market, server, faction)
  const pickerServer = publicData && requested.market ? '' : server
  const choices = useMemo(() => marketChoices(markets, pickerServer, faction), [markets, pickerServer, faction])
  const state = useMemo(() => ({ ...requested, market: marketKey, page: publicData ? Math.min(requested.page, 100) : requested.page }), [requested, marketKey, publicData])
  const favoriteData = useMarketResource(!publicData && marketKey ? `/api/market/favorites?market=${encodeURIComponent(marketKey)}` : '')
  const favoriteRows = useMemo(() => favoriteData.data?.favorites || [], [favoriteData.data])
  const favoriteSet = useMemo(() => new Set(favoriteRows.map((entry) => entry.item.itemId)), [favoriteRows])
  const reloadFavorites = favoriteData.reload
  const inputRef = useRef(null)
  const inspectors = useInspectors({ persistent: !publicData })
  const { open: openInspector, close: closeInspector } = inspectors.actions
  const diagnostics = state.tab === 'diagnostics' && isAdmin
  const shopping = state.tab === 'shopping' && !publicData
  const changeView = (tab, extra = {}) => goAuction({ ...state, item: null, key: '', list: '', add: '', tab, ...extra }, server)
  const swapped = requested.market && marketKey && requested.market !== marketKey
  const marketNotice = swapped ? `Requested market unavailable. Showing ${market?.name}.`
    : publicData && requested.market && !market && markets.length ? 'That house is unavailable. Choose a house to browse.'
      : choices.otherServers && (!publicData || !market) ? 'No auction data for this server yet.' : ''

  // A link to an item (dungeon loot, the item catalog) opens its window, on
  // History for a history link.
  const publicLink = useRef('')
  useEffect(() => {
    if (!state.item || !marketKey || diagnostics) {
      publicLink.current = ''
      return
    }
    const link = [marketKey, state.item, state.key, state.tab, state.range].join('|')
    if (publicData && publicLink.current === link) return
    publicLink.current = link
    openInspector({ itemId: state.item, itemKey: state.key || '', tab: state.tab === 'history' ? 'history' : 'overview',
      ...(publicData ? { range: state.range === 'all' ? '1y' : state.range } : {}) })
    if (!publicData) goAuction({ ...state, tab: 'browse', item: null, key: '' }, server, { replace: true })
  }, [state, marketKey, server, openInspector, diagnostics, publicData])

  // Escape closes the item window on top, as in the game, unless something
  // inside the page (a menu, a field) used it.
  const windows = inspectors.windows
  useEffect(() => {
    function onKey(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || !windows.length) return
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return
      const top = [...windows].sort((a, b) => (b.z || 0) - (a.z || 0))[0]
      closeInspector(top.id)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [windows, closeInspector])

  const onInspect = useCallback((item) => openInspector(item), [openInspector])
  const steps = auctionHistory()

  if (status === 'loading') return <div className="ah ah--loading" aria-busy="true"><div className="ah-loading" aria-label="Loading">Loading</div></div>
  if (status === 'error') return <div className="ah"><p className="ah-empty">The Auction House could not be loaded. <button type="button" className="ah-button gw-tactile" onClick={reload}>Retry</button></p></div>
  return (
    <div className="ah" data-tab={diagnostics ? 'diagnostics' : 'browse'}>
      <div className="ah__window gw-glass">
        <header className="ah__band">
          <div className="ah__band-side">
            {markets.length || steps.canBack || steps.canForward ? <span className="ah-nav" role="group" aria-label="Auction House history">
              <button type="button" className="ah-button gw-tactile" onClick={auctionBack} disabled={!steps.canBack} aria-label="Back" title="Back"><Icon name="back" size={15} /></button>
              <button type="button" className="ah-button gw-tactile" onClick={auctionForward} disabled={!steps.canForward} aria-label="Forward" title="Forward"><Icon name="back" className="ah-forward" size={15} /></button>
            </span> : null}
            <h2 className="ah__title">{diagnostics ? 'Auction House Diagnostics' : shopping ? 'Shopping lists' : 'Browse Auctions'}</h2>
            {!publicData && !diagnostics ? (
              <button type="button" className="ah-button gw-tactile" onClick={() => changeView(shopping ? 'browse' : 'shopping')}>
                {shopping ? 'Browse Auctions' : 'Shopping lists'}
              </button>
            ) : null}
            {inspectors.windows.length ? (
              <div className="ah-window-actions">
                <button type="button" className="ah-button gw-tactile" onClick={inspectors.actions.reset}>Reset windows</button>
                <button type="button" className="ah-button gw-tactile" onClick={inspectors.actions.closeAll} title="Close every unpinned item window">Close all</button>
              </div>
            ) : null}
            {isAdmin ? <a className="ah-button gw-tactile" href={auctionHref({ ...state, tab: diagnostics ? 'browse' : 'diagnostics' }, server)}>{diagnostics ? 'Back to the Auction House' : 'Diagnostics'}</a> : null}
          </div>
          <div className="ah__band-side ah__band-side--end">
            {markets.length ? <HousePicker choices={choices.groups} market={market} onChange={(next) => goAuction({ ...readAuctionState(window.location.search), market: next, page: 1, sel: '' }, server)} /> : null}
            <HouseFreshness market={market} />
          </div>
        </header>
        {marketNotice ? <p className="ah-market-notice" role="status">{marketNotice}</p> : null}
        {!markets.length && !diagnostics && !shopping ? (
          <div className="ah-empty ah-empty--wide">
            <strong>No auction data yet.</strong>
            <p>Prices appear after a player with Guildweaver opens the Auction House in the game and syncs.</p>
          </div>
        ) : null}
        {markets.length > 0 && !diagnostics && !shopping && (!publicData || marketKey) ? (
          <>
            <AuctionBrowse state={state} server={server} active inputRef={inputRef} favorites={favoriteSet} favoriteRows={favoriteRows}
              favoritesStatus={favoriteData.status} onFavoritesChange={reloadFavorites} onInspect={onInspect}
              onAddToList={!publicData ? (itemId) => changeView('shopping', { add: String(itemId) }) : undefined} />
          </>
        ) : null}
        {shopping ? <ShoppingLists key={marketKey} market={market} listId={state.list} addItemId={state.add} onSelect={(list, options) => goAuction({ ...state, list }, server, options)} onClearItem={() => goAuction({ ...state, add: '' }, server, { replace: true })} onInspect={onInspect} /> : null}
        {diagnostics ? <div className="ah-pane ah-pane--single"><section className="ah-pane__right"><MarketDiagnostics /></section></div> : null}
      </div>
      {!publicData || marketKey ? <InspectorLayer inspectors={inspectors} marketKey={marketKey} marketName={market?.name || ''} favorites={favoriteSet} onFavoritesChange={reloadFavorites} /> : null}
    </div>
  )
}
