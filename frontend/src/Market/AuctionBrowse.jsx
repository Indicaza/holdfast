import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Icon } from '../Player/ui.jsx'
import { usePublicData } from '../Api/publicData.js'
import { AuctionItem, FavoriteStar } from './AuctionParts.jsx'
import { goAuction } from './auctionNavigation.js'
import { Coins, Freshness, ListingState } from './MarketComponents.jsx'
import { nextSort, pickCategory, rowId } from './marketBrowse.js'
import { RARITIES, rarityList, rarityValue, readAuctionState, readRecentSearches, rememberSearch } from './marketFormat.js'
import { marketWrite, useMarketApi, useMarketResource, useSuggestions } from './useMarket.js'

// The Buy tab: WoW Forever's browse view. Search bar on top, the category
// list on the left, the results list (Price, Name, Available) on the right.

const COLUMNS = [
  { id: 'name', label: 'Name', firstDir: 'asc' },
  { id: 'price', label: 'Price', numeric: true, firstDir: 'asc' },
  { id: 'level', label: 'Req. Lvl', numeric: true, firstDir: 'desc', detail: true },
  { id: 'quantity', label: 'Available', numeric: true, firstDir: 'desc' },
]

function typing(event) {
  return ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName) || event.target.isContentEditable || Boolean(event.target.closest?.('[role="dialog"]'))
}

function rowItem(row) {
  return row.item.nameKnown || !row.variantName || row.variant ? row.item : { ...row.item, name: row.variantName }
}

// A random-suffix version is shown by its own name, as in the game.
function rowVariant(row) {
  return row.variant && row.variantName ? row.variantName : ''
}

// What a search depends on: nothing else in the URL refetches it. Searches
// show what is on the house, as in the game.
function searchUrl(state, home, api, publicData) {
  if (!state.market) return ''
  const params = new URLSearchParams({ market: state.market, page: String(home ? 1 : state.page), pageSize: home ? '10' : '50', listed: publicData && !state.listed ? '0' : '1' })
  if (!home) {
    for (const key of ['q', 'category', 'sub', 'slot', 'rarity', 'minLevel', 'maxLevel', 'sort']) if (state[key]) params.set(key, state[key])
    if (state.sort) params.set('dir', state.dir)
  }
  return `${api}/search?${params}`
}

// Nothing searched, no category, no filter: the favorites.
function isHome(state) {
  return !state.q && !state.category && !state.rarity && !state.minLevel && !state.maxLevel
}

function favoriteRow(entry) {
  const price = entry.price
  const listed = Boolean(price && !price.variantsOnly && price.quantity > 0)
  return { item: entry.item, itemKey: price?.itemKey && !price.variantsOnly ? price.itemKey : null, variant: null, variantName: null,
    ...(price && !price.variantsOnly ? price : {}), listing: listed ? 'listed' : price?.variantsOnly ? 'variants' : price ? 'none_listed' : 'unknown',
    variants: price?.variantsOnly ? price.variants.length : 0, observedAt: price?.observedAt ?? null, ageSeconds: price?.ageSeconds ?? null }
}

// The name box: suggestions as you type (their own small request), recent
// searches; Enter or Search searches what is typed.
function NameField({ value, onChange, inputRef, marketKey, onPick, onSubmit }) {
  const publicData = usePublicData()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const blurTimer = useRef(0)
  useEffect(() => () => clearTimeout(blurTimer.current), [])
  const suggestions = useSuggestions(open ? value : '', marketKey)
  const [recent, setRecent] = useState(() => publicData ? [] : readRecentSearches())
  const showRecent = open && !value.trim() && recent.length > 0
  const options = showRecent ? recent.map((entry) => ({ recent: true, name: entry })) : suggestions
  function choose(entry) {
    setOpen(false)
    setActive(-1)
    if (entry.recent) { onChange(entry.name); onSubmit(entry.name); return }
    if (!publicData) setRecent(rememberSearch(entry.name))
    onPick(entry)
  }
  return (
    <div className="ah-search__box gw-recessed">
      <Icon name="search" size={17} />
      <input ref={inputRef} type="search" value={value} placeholder="Search item name or ID" autoComplete="off" maxLength={100}
        aria-label="Name" aria-autocomplete="list" aria-expanded={open && options.length > 0} aria-controls={open && options.length ? 'ah-suggest' : undefined} role="combobox"
        aria-activedescendant={open && options[active] ? `ah-opt-${active}` : undefined}
        onChange={(event) => { clearTimeout(blurTimer.current); onChange(event.target.value); setOpen(true); setActive(-1) }}
        onFocus={() => { clearTimeout(blurTimer.current); setOpen(true) }}
        onBlur={() => { clearTimeout(blurTimer.current); blurTimer.current = setTimeout(() => setOpen(false), 150) }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); setActive((index) => Math.min(options.length - 1, index + 1)) }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((index) => Math.max(-1, index - 1)) }
          else if (event.key === 'Enter') {
            if (open && options[active]) { event.preventDefault(); choose(options[active]) }
            else { setOpen(false); if (!publicData) setRecent(rememberSearch(value)) }
          } else if (event.key === 'Escape') {
            event.preventDefault()
            if (open) setOpen(false); else event.currentTarget.blur()
          }
        }} />
      {value ? <button type="button" className="ah-search__clear" aria-label="Clear search text" title="Clear"
        onMouseDown={(event) => event.preventDefault()} onClick={() => { onChange(''); inputRef.current?.focus() }}><Icon name="close" size={15} /></button> : null}
      {open && options.length ? (
        <ul id="ah-suggest" className="ah-suggest gw-glass" role="listbox" aria-label={showRecent ? 'Recent searches' : 'Suggestions'}>
          {showRecent ? <li className="ah-suggest__head" aria-hidden="true">Recent</li> : null}
          {options.map((entry, index) => (
            <li key={entry.recent ? `r:${entry.name}` : entry.itemId} id={`ah-opt-${index}`} role="option" aria-selected={index === active}
              className={index === active ? 'is-active' : ''} onMouseDown={(event) => { event.preventDefault(); choose(entry) }}>
              {entry.recent ? <span>↺ {entry.name}</span> : (
                <>
                  <AuctionItem item={entry} size={20} />
                  <span className="ah-suggest__meta">
                    {entry.priced ? <><Coins value={entry.minUnitBuyout} compact /> · {entry.quantity?.toLocaleString('en-US')}</>
                      : entry.listed ? `${entry.variants} version${entry.variants === 1 ? '' : 's'}` : publicData ? 'no price recorded' : 'none on this AH'}
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function FilterMenu({ state, server, levels, setLevels }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const close = (event) => { if (!ref.current?.contains(event.target)) setOpen(false) }
    const escape = (event) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setOpen(false); if (ref.current?.contains(event.target)) ref.current.querySelector('button')?.focus() } }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', escape, true)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape, true) }
  }, [open])
  // Ticks show at once; the results follow.
  const [checked, setChecked] = useState(() => rarityList(state.rarity))
  useEffect(() => { setChecked(rarityList(state.rarity)) }, [state.rarity])
  const active = Boolean(state.rarity || state.minLevel || state.maxLevel || levels.minLevel || levels.maxLevel)
  const apply = (patch) => goAuction({ ...state, ...levels, ...patch, page: 1, sel: '' }, server)
  const level = (name) => (
    <input className="gw-recessed" aria-label={name === 'minLevel' ? 'Minimum level' : 'Maximum level'} inputMode="numeric" value={levels[name]} maxLength={3}
      onChange={(event) => setLevels({ ...levels, [name]: event.target.value.replace(/\D/g, '') })}
      onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); apply({}) } }} />
  )
  return (
    <div className="ah-filter" ref={ref}>
      <button type="button" className="ah-button gw-tactile" aria-expanded={open} aria-controls={open ? "ah-filters" : undefined} onClick={() => setOpen((value) => !value)}>Filter{active ? <span className="ah-filter-dot" aria-hidden="true" /> : null}</button>
      {active ? (
        <button type="button" className="ah-button gw-tactile" aria-label="Clear filters" title="Clear filters"
          onClick={() => { setLevels({ minLevel: '', maxLevel: '' }); goAuction({ ...state, minLevel: '', maxLevel: '', rarity: '', page: 1, sel: '' }, server) }}><Icon name="close" size={16} /></button>
      ) : null}
      {open ? (
        <div className="ah-filter__menu gw-glass" id="ah-filters" role="group" aria-label="Filters">
          <div className="ah-filter__title" id="ah-filter-level">Level Range</div>
          <div className="ah-filter__levels" role="group" aria-labelledby="ah-filter-level">
            {level('minLevel')}<span aria-hidden="true">-</span>{level('maxLevel')}
          </div>
          <div className="ah-filter__title" id="ah-filter-rarity">Rarity</div>
          <div className="ah-filter__checks" role="group" aria-labelledby="ah-filter-rarity">
            {RARITIES.map((rarity) => {
              const on = checked.includes(rarity.id)
              return (
                <label key={rarity.id} className={`ah-check ah-check--q${rarity.id}`}>
                  <input type="checkbox" className="gw-checkbox" checked={on}
                    onChange={() => {
                      const next = on ? checked.filter((id) => id !== rarity.id) : [...checked, rarity.id]
                      setChecked(next)
                      apply({ rarity: rarityValue(next) })
                    }} />
                  <span>{rarity.label}</span>
                </label>
              )
            })}
          </div>
          <button type="button" className="ah-button gw-tactile" onClick={() => { apply({}); setOpen(false); ref.current?.querySelector('button')?.focus() }}>Apply filters</button>
        </div>
      ) : null}
    </div>
  )
}

// AuctionHouseSearchBarTemplate: favorites, the search box, Filter, Search.
// Search (or Enter) searches the selected category with the text.
function SearchBar({ state, server, inputRef, onPick, home, picked, onFavorites, hasFavorites, publicData }) {
  const [draft, setDraft] = useState(null)
  const value = draft?.query === state.q ? draft.value : state.q
  const changeValue = (text) => setDraft({ query: readAuctionState(window.location.search).q, value: text })
  const [levels, setLevels] = useState({ minLevel: state.minLevel, maxLevel: state.maxLevel })
  // Follow the link while rendering, not in an effect: an effect also runs
  // after the first render and would erase what was typed before it.
  const [linked, setLinked] = useState(state)
  if (linked.q !== state.q || linked.minLevel !== state.minLevel || linked.maxLevel !== state.maxLevel) {
    setLinked(state)
    if (linked.q !== state.q && draft?.query !== state.q) setDraft(null)
    if (linked.minLevel !== state.minLevel || linked.maxLevel !== state.maxLevel) setLevels({ minLevel: state.minLevel, maxLevel: state.maxLevel })
  }
  function search(q = inputRef.current?.value ?? value) {
    const latest = readAuctionState(window.location.search)
    goAuction({ ...latest, market: latest.market || state.market, ...levels, q: q.trim(), category: picked[0] || '', sub: picked[1] || '', slot: picked[2] || '', page: 1, sel: '' }, server)
  }
  return (
    <form className="ah-search" role="search" aria-label="Search the auction house" onSubmit={(event) => { event.preventDefault(); search() }}>
      {!publicData ? <button type="button" className="ah-button ah-fav-button gw-tactile" title="Favorites" aria-label="Show favorites" aria-pressed={home}
        onClick={() => { setDraft(null); onFavorites(); goAuction({ market: state.market, tab: 'browse' }, server) }}>
        <span aria-hidden="true">{hasFavorites ? '★' : '☆'}</span><span>Favorites</span>
      </button> : null}
      <NameField value={value} onChange={changeValue} inputRef={inputRef} marketKey={state.market} onSubmit={search}
        onPick={(entry) => { changeValue(entry.name); onPick(entry) }} />
      <button type="submit" className="ah-button ah-button--search gw-tactile">Search</button>
      <FilterMenu state={state} server={server} levels={levels} setLevels={setLevels} />
    </form>
  )
}

// AuctionHouseCategoriesList, as in the game: one selected path, shown
// open; clicking a category selects it, clicking it again selects its
// parent. Choosing a category with no subcategories shows it at once;
// choosing one with subcategories only opens it, and Search shows all of
// it (opening a branch never replaces the results).
const CategoryList = memo(function CategoryList({ categories, picked, onPick }) {
  const [mobileOpen, setMobileOpen] = useState(false)
  const render = (nodes, parent, depth) => nodes.map((node) => {
    const keys = [...parent, node.key]
    const path = keys.join('/')
    const children = node.subcategories || []
    const onPath = keys.length <= picked.length && keys.every((key, index) => picked[index] === key)
    const exact = onPath && keys.length === picked.length
    const expanded = onPath && children.length > 0
    return (
      <li key={path} role="treeitem" aria-selected={exact} aria-expanded={children.length ? expanded : undefined}>
        <button type="button" className={`ah-cat gw-tactile${depth ? ' ah-cat--nested' : ' ah-cat--root'}${children.length ? '' : ' ah-cat--leaf'}${onPath ? ' is-selected' : ''}`}
          aria-expanded={children.length ? expanded : undefined} onClick={() => onPick(keys, !children.length)} aria-current={exact ? 'true' : undefined}>
          {children.length ? <Icon className={expanded ? 'ah-cat-chevron is-open' : 'ah-cat-chevron'} name="chevron" size={14} /> : <span className="ah-cat-leaf" aria-hidden="true" />}
          <span className="ah-cat__label">{node.label}</span>
        </button>
        {expanded ? <ul role="group" className="ah-cats__branch">{render(children, keys, depth + 1)}</ul> : null}
      </li>
    )
  })
  return (
    <nav className="ah-cats gw-glass" aria-label="Categories">
      <h3>Categories</h3>
      <button type="button" className="ah-cats-toggle ah-button gw-tactile" aria-expanded={mobileOpen} aria-controls="ah-categories" onClick={() => setMobileOpen((value) => !value)}>Categories <Icon name="chevron" size={15} /></button>
      <ul id="ah-categories" className={mobileOpen ? 'is-open' : undefined} role="tree" aria-label="Item categories">{render(categories, [], 0)}</ul>
    </nav>
  )
})

function Cell({ column, row, onInspect }) {
  const listed = row.listing === 'listed'
  switch (column.id) {
    case 'price':
      if (listed) return <Coins value={row.minUnitBuyout} compact />
      if (row.listing === 'variants') return <span className="ah-listing ah-listing--none">{row.variants} versions</span>
      return <ListingState listing={row.listing} observedAt={row.observedAt} note={row.listingNote} ageSeconds={row.ageSeconds} />
    case 'name':
      return <AuctionItem item={rowItem(row)} variantName={rowVariant(row)} isVariant={Boolean(row.variant)} size={28} className={onInspect ? 'ah-result-item' : ''}
        onClick={onInspect ? (event) => { event.stopPropagation(); onInspect(row) } : undefined} />
    case 'level': return row.item.requiredLevel || ''
    case 'quantity': return listed ? row.quantity.toLocaleString('en-US') : '—'
    default: return null
  }
}

// A search with nothing on this house: say so, and name the known items
// that matched but are not listed here, with why.
function NothingListed({ state, data, onInspect }) {
  const known = data?.unlisted?.items || []
  return (
    <div className="ah-empty">
      No auctions for “{state.q}” on this auction house.
      {known.length ? (
        <ul className="ah-known">{known.map((row) => (
          <li key={row.item.itemId}>
            <button type="button" className="ah-button gw-tactile" onClick={() => onInspect(row)}><AuctionItem item={row.item} size={22} /></button>
            <ListingState listing={row.listing} observedAt={row.observedAt} note={row.listingNote} ageSeconds={row.ageSeconds} />
          </li>
        ))}</ul>
      ) : <p>No item by that name or ID is known yet.</p>}
      {state.category || state.rarity || state.minLevel || state.maxLevel ? <p>A category or filter is on.</p> : null}
    </div>
  )
}

export default function AuctionBrowse({ state, server, active, inputRef, favorites, favoriteRows, favoritesStatus, onFavoritesChange, onInspect, onAddToList }) {
  const publicData = usePublicData()
  const api = useMarketApi()
  const home = !publicData && isHome(state)
  const url = searchUrl(state, home, api, publicData)
  // At home the request is small: its category counts fill the list.
  const search = useMarketResource(url)
  const data = search.data
  const rows = useMemo(() => (home ? favoriteRows.map(favoriteRow) : data?.results || []), [home, favoriteRows, data])
  const tableRef = useRef(null)
  const scrollRef = useRef(null)
  // The selection shows at once; the link follows (replaced, not a step).
  const [sel, setSel] = useState(state.sel)
  useEffect(() => { setSel(state.sel) }, [state.sel])
  const selected = rows.find((row) => rowId(row) === sel) || null
  const total = home ? rows.length : data?.total || 0
  const pageSize = data?.pageSize || 50
  const pages = home ? 1 : Math.min(data?.pageLimit ?? Infinity, Math.max(1, Math.ceil(total / pageSize)))
  const status = home ? favoritesStatus : search.status
  const detail = !home && data?.detailColumn === 'level'
  const columns = COLUMNS.filter((column) => !column.detail || detail)
  const select = (row) => {
    setSel(rowId(row))
    goAuction({ ...state, sel: rowId(row) }, server, { replace: true })
  }
  // The selected category (the game's): a link or Back sets it; clicks
  // move it without searching unless a category with no subcategories is
  // chosen.
  const urlPath = [state.category, state.sub, state.slot].filter(Boolean).join('/')
  const [picked, setPicked] = useState(() => (urlPath ? urlPath.split('/') : []))
  useEffect(() => { setPicked(urlPath ? urlPath.split('/') : []) }, [urlPath])
  const pick = useCallback((keys, leaf) => {
    const next = pickCategory(picked, keys)
    setPicked(next)
    if (leaf && next.length === keys.length) goAuction({ ...state, category: keys[0], sub: keys[1] || '', slot: keys[2] || '', page: 1, sel: '' }, server)
  }, [picked, state, server])
  const clearPicked = useCallback(() => setPicked([]), [])
  const inspect = (row) => onInspect({ itemId: row.item.itemId, itemKey: row.variant ? row.itemKey : '', name: rowVariant(row) || rowItem(row).name, qualityId: row.item.qualityId })

  // A new list starts at the top; selecting, item windows and tabs never
  // move it.
  const listKey = home ? 'home' : url
  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0 }, [listKey])

  // Keys while Buy is shown: / search, ↑↓ select, Enter opens, F favorite, [ ] pages.
  useEffect(() => {
    if (!active) return undefined
    function onKey(event) {
      if ((event.key === '/' && !typing(event)) || (event.altKey && event.key.toLowerCase() === 'k')) { event.preventDefault(); inputRef.current?.focus(); return }
      if (event.defaultPrevented || typing(event) || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'Enter' && event.target.closest?.('button, a')) return
      const index = rows.findIndex((row) => rowId(row) === sel)
      const move = (delta) => {
        const next = Math.max(0, Math.min(rows.length - 1, (index < 0 ? (delta > 0 ? -1 : rows.length) : index) + delta))
        if (!rows[next]) return
        select(rows[next])
        tableRef.current?.querySelectorAll('tbody tr')[next]?.scrollIntoView({ block: 'nearest' })
      }
      if (event.key === 'ArrowDown' || event.key === 'j') move(1)
      else if (event.key === 'ArrowUp' || event.key === 'k') move(-1)
      else if (event.key === 'Enter' && selected && !event.target.closest?.('button, a')) inspect(selected)
      else if (!publicData && event.key === 'f' && selected) {
        const itemId = selected.item.itemId
        marketWrite(`/api/market/favorites/${itemId}`, { method: favorites.has(itemId) ? 'DELETE' : 'PUT' }).then(onFavoritesChange)
      } else if (event.key === '[' && !home && state.page > 1) goAuction({ ...state, page: state.page - 1, sel: '' }, server)
      else if (event.key === ']' && !home && state.page < pages) goAuction({ ...state, page: state.page + 1, sel: '' }, server)
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })

  const from = total ? (state.page - 1) * pageSize + 1 : 0
  const to = home ? total : Math.min(total, state.page * pageSize)
  const where = data?.filters?.category?.labels?.join(' › ')
  return (
    <div className="ah-buy" hidden={!active}>
      <SearchBar state={state} server={server} inputRef={inputRef} home={home} picked={picked} onFavorites={clearPicked} hasFavorites={favoriteRows.length > 0} publicData={publicData} onPick={(entry) => {
        goAuction({ ...state, q: entry.name, page: 1, sel: '' }, server)
        onInspect({ itemId: entry.itemId, itemKey: '', name: entry.name, qualityId: entry.qualityId })
      }} />
      <CategoryList categories={data?.categories || []} picked={picked} onPick={pick} />
      <section className="ah-list gw-glass" aria-label="Results" aria-busy={status === 'loading' || status === 'refreshing'}>
        <div className="ah-list__context">
          {home ? 'Favorites' : state.q ? <>Results for “{state.q}”{where ? <small>in {where}</small> : null}</> : where || 'Results'}
        </div>
        {status === 'loading' ? <div className="ah-loading" aria-label="Searching">Searching</div> : null}
        {status === 'error' || status === 'missing' ? <div className="ah-empty">{home ? 'Favorites could not be loaded.' : 'The auction house could not be searched.'} <button type="button" className="ah-button gw-tactile" onClick={home ? onFavoritesChange : search.reload}>Retry</button></div> : null}
        {home && status === 'ready' && !rows.length ? (
          <div className="ah-empty">No favorites yet.<p>Search for an item or pick a category, then click the star to keep an item here with its price on this auction house.</p></div>
        ) : null}
        {!home && data && !rows.length && status !== 'loading' ? (state.q ? <NothingListed state={state} data={data} onInspect={inspect} />
          : <div className="ah-empty">{state.category ? 'No listings were recorded here in this category.' : 'No listings were recorded for this house. Search by item name or ID to check its history.'}</div>) : null}
        {rows.length ? (
          <div className="ah-table-wrap" ref={scrollRef}>
            <table ref={tableRef} className="ah-table" aria-rowcount={total + 1} aria-label="Auction items">
              <thead>
                <tr>
                  {columns.map((column) => {
                    const sorted = !home && state.sort === column.id
                    return (
                      <th key={column.id} scope="col" className={`ah-col-${column.detail ? 'detail' : column.id}`} aria-sort={sorted ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                        {home ? <span className={`ah-head${column.numeric ? ' ah-head--num' : ''}`}>{column.label}</span> : (
                          <button type="button" className={`ah-head${column.numeric ? ' ah-head--num' : ''}`} onClick={() => goAuction({ ...state, ...nextSort(state, column), page: 1, sel: '' }, server)}>
                            {column.label}{sorted ? <span className="ah-head__arrow" aria-hidden="true">{state.dir === 'desc' ? '↓' : '↑'}</span> : null}
                          </button>
                        )}
                      </th>
                    )
                  })}
                  {!publicData ? <th scope="col" className="ah-col-fav"><span className="ah-head"><span className="gw-sr">Favorite</span></span></th> : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => {
                  const id = rowId(row)
                  const isSelected = id === sel
                  return (
                    <tr key={id} data-row={id} aria-rowindex={from + index + 1} aria-selected={isSelected}
                      className={`${isSelected ? 'is-selected' : ''}${row.listing !== 'listed' ? ' is-unlisted' : ''}`}
                      onClick={() => { if (!isSelected) select(row) }} onDoubleClick={publicData ? undefined : () => inspect(row)}>
                      {columns.map((column) => <td key={column.id} className={`ah-col-${column.detail ? 'detail' : column.id}`}><Cell column={column} row={row} onInspect={publicData ? inspect : undefined} /></td>)}
                      {!publicData ? <td className="ah-col-fav"><FavoriteStar itemId={row.item.itemId} favorite={favorites.has(row.item.itemId)} onChange={onFavoritesChange} /></td> : null}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {!home && total ? (
          <footer className="ah-list__foot">
            <span aria-live="polite">{rows.length ? `${from}–${to} of ${total.toLocaleString('en-US')}` : 'No results on this page'}{data?.pageLimit && state.page === data.pageLimit && total > pages * pageSize ? ' · Narrow your search for more results' : ''}</span>
            <span className="ah-spacer" />
            <nav className="ah-pager" aria-label="Pages">
              <button type="button" className="ah-button gw-tactile" disabled={state.page <= 1} onClick={() => goAuction({ ...state, page: state.page - 1, sel: '' }, server)} aria-label="Previous page"><Icon name="back" size={15} /></button>
              <span>{state.page} / {pages}</span>
              <button type="button" className="ah-button gw-tactile" disabled={state.page >= pages} onClick={() => goAuction({ ...state, page: state.page + 1, sel: '' }, server)} aria-label="Next page"><Icon name="back" size={15} className="ah-forward" /></button>
            </nav>
          </footer>
        ) : null}
        {selected ? (
          <div className="ah-selection" aria-label="Selected item">
              <strong>{rowVariant(selected) || rowItem(selected).name}</strong>
              {selected.listing === 'listed' ? (
                <Freshness price={selected} />
              ) : <ListingState listing={selected.listing} observedAt={selected.observedAt} note={selected.listingNote} ageSeconds={selected.ageSeconds} />}
              <span className="ah-spacer" />
              {onAddToList ? <button type="button" className="ah-button gw-tactile" onClick={() => onAddToList(selected.item.itemId)}>Add to list</button> : null}
              <button type="button" className="ah-button gw-tactile" onClick={() => inspect(selected)} title="Open (Enter or double-click)">Open</button>
          </div>
        ) : null}
      </section>
    </div>
  )
}
