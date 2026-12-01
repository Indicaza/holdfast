import { useEffect, useState } from 'react'
import { PublicDataContext } from '../Api/publicData.js'
import { GameTooltipHover } from '../Intelligence/GameTooltip.jsx'
import { QUALITY_NAMES } from '../Intelligence/inventoryModel.js'
import { pickCategory } from '../Market/marketBrowse.js'
import { navigate } from '../Navigation/navigation.js'
import { Icon } from '../Player/ui.jsx'
import { ItemIcon } from '../WowAssets/WowIcon.jsx'
import { catalogLink, isFiltered, withCategory } from './catalogLinks.js'

const SEARCH_DELAY_MS = 300
const VIEW_KEY = 'guildweaver:items:view'

export function CatalogIcon({ item, size }) {
  return <PublicDataContext.Provider value={true}><ItemIcon item={item} size={size} /></PublicDataContext.Provider>
}

function storedView() {
  try { return globalThis.localStorage?.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid' } catch { return 'grid' }
}

// Searches a moment after typing stops, or at once with Enter or the button.
// The text follows the address (Back, Clear filters) without losing what is
// being typed while a search of its own is on its way.
export function CatalogSearch({ q, disabled, onSearch }) {
  const [text, setText] = useState(q)
  const [sent, setSent] = useState(q)
  const [seen, setSeen] = useState(q)
  if (q !== seen) {
    setSeen(q)
    if (q !== sent) {
      setSent(q)
      setText(q)
    }
  }
  const wanted = text.trim()
  const search = () => {
    setSent(wanted)
    onSearch(wanted)
  }

  useEffect(() => {
    if (disabled || wanted === sent) return undefined
    const timer = setTimeout(() => {
      setSent(wanted)
      onSearch(wanted)
    }, SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [wanted, sent, disabled, onSearch])

  return (
    <form className="catalog-search" role="search" onSubmit={(event) => { event.preventDefault(); if (!disabled) search() }}>
      <label htmlFor="catalog-search">Search items</label>
      <div>
        <span className="catalog-search__field gw-recessed">
          <Icon name="search" size={16} />
          <input id="catalog-search" type="search" placeholder="Item name or ID" maxLength={100} autoComplete="off"
            value={text} onChange={(event) => setText(event.target.value)} />
        </span>
        <button type="submit" className="gw-btn gw-tactile" disabled={disabled}>Search</button>
      </div>
    </form>
  )
}

export function Field({ id, label, children }) {
  return <div className="catalog-field"><label htmlFor={id}>{label}</label>{children}</div>
}

// A level is applied on Enter or when the field is left, not on each digit.
function LevelInput({ id, label, value, max, onCommit }) {
  const commit = (event) => {
    const next = event.target.value.trim()
    if (next !== value && event.target.validity.valid) onCommit(next)
  }
  return (
    <input key={value} id={id} className="gw-recessed" type="number" inputMode="numeric" min="0" max={max} step="1" aria-label={label}
      placeholder={label.startsWith('Min') ? 'Min' : 'Max'} defaultValue={value} onBlur={commit}
      onKeyDown={(event) => { if (event.key === 'Enter') commit(event) }} />
  )
}

// A filter shows only when this game version has data for it, or when the
// address already uses it.
function Filters({ state: current, scope, facets }) {
  const [open, setOpen] = useState(false)
  // A choice shows at once, and the next one builds on it, while the address
  // catches up.
  const address = catalogLink(null, scope, current)
  const [chosen, setChosen] = useState({ address, change: {} })
  // Any new address settles it, so Back never brings an old choice back.
  if (chosen.address !== address) setChosen({ address, change: {} })
  const pending = chosen.address === address ? chosen.change : {}
  const state = { ...current, ...pending }
  const apply = (change) => {
    setChosen({ address, change: { ...pending, ...change } })
    navigate(catalogLink(null, scope, { ...state, ...change, after: '' }), { preserveScroll: true })
  }
  const select = (key, id, label, children) => (
    <Field id={id} label={label}>
      <select id={id} className="gw-recessed" value={state[key]} onChange={(event) => apply({ [key]: event.target.value })}>{children}</select>
    </Field>
  )
  const gear = !state.category || /^(weapons|armor)(\/|$)/.test(state.category)
  const slots = facets?.slots || []
  const professions = facets?.professions || []
  const maxLevel = facets?.levels?.max
  const active = ['quality', 'slot', 'minLevel', 'maxLevel', 'profession', 'incomplete'].filter((key) => state[key]).length
  return (
    <div className="catalog-filter-area">
      <button type="button" className="catalog-disclosure gw-glass" aria-expanded={open} aria-controls="catalog-filters" onClick={() => setOpen((value) => !value)}>
        <span>Filters and sorting{active ? ` (${active})` : ''}</span><Icon name="chevron" size={16} />
      </button>
      <div id="catalog-filters" className={`catalog-filters${open ? ' is-open' : ''}`}>
        {select('quality', 'catalog-quality', 'Quality', <>
          <option value="">Any quality</option>
          {QUALITY_NAMES.map((name, id) => <option key={name} value={id}>{name}</option>)}
          <option value="8">Token</option>
        </>)}
        {(gear && slots.length) || state.slot ? select('slot', 'catalog-slot', 'Slot', <>
          <option value="">Any slot</option>
          {slots.map((slot) => <option key={slot.key} value={slot.key}>{slot.label}</option>)}
        </>) : null}
        {maxLevel || state.minLevel || state.maxLevel ? (
          <fieldset className="catalog-field catalog-levels">
            <legend>Required level</legend>
            <div>
              <LevelInput id="catalog-min-level" label="Minimum required level" max={1000} value={state.minLevel} onCommit={(minLevel) => apply({ minLevel })} />
              <span aria-hidden="true">–</span>
              <LevelInput id="catalog-max-level" label="Maximum required level" max={1000} value={state.maxLevel} onCommit={(maxLevelValue) => apply({ maxLevel: maxLevelValue })} />
            </div>
          </fieldset>
        ) : null}
        {professions.length || state.profession ? select('profession', 'catalog-profession', 'Profession', <>
          <option value="">Any profession</option>
          {professions.map((profession) => <option key={profession.id} value={profession.id}>{profession.name}</option>)}
        </>) : null}
        {select('sort', 'catalog-sort', 'Sort by', <>
          <option value="">Name</option>
          <option value="quality">Rarity</option>
          <option value="id">Item ID</option>
        </>)}
        {facets?.incomplete || state.incomplete ? (
          <label className="catalog-incomplete">
            <input type="checkbox" className="gw-checkbox" checked={Boolean(state.incomplete)}
              onChange={(event) => apply({ incomplete: event.target.checked ? '1' : '' })} />
            <span>Show incomplete records{facets?.incomplete ? ` (${facets.incomplete.toLocaleString()})` : ''}</span>
          </label>
        ) : null}
      </div>
    </div>
  )
}

// The Auction House's categories that have items here. As there, choosing
// the chosen category again goes up to its parent.
function Categories({ state, scope, facets }) {
  const [open, setOpen] = useState(false)
  const categories = facets?.categories || []
  const selected = state.category ? state.category.split('/') : []
  const link = (category, label, items, current, depth) => (
    <a className="catalog-category" style={{ '--depth': depth }} aria-current={current ? 'true' : undefined}
      href={catalogLink(null, scope, withCategory(state, category))} onClick={() => setOpen(false)}>
      <span>{label}</span>{items == null ? null : <small>{items.toLocaleString()}</small>}
    </a>
  )
  const render = (nodes, parent) => nodes.filter((node) => node.items).map((node) => {
    const keys = [...parent, node.key]
    const onPath = keys.every((key, index) => selected[index] === key)
    const exact = onPath && keys.length === selected.length
    return (
      <li key={keys.join('/')}>
        {link(pickCategory(selected, keys).join('/'), node.label, node.items, exact, parent.length)}
        {onPath && node.subcategories.some((child) => child.items) ? <ul>{render(node.subcategories, keys)}</ul> : null}
      </li>
    )
  })
  if (!categories.some((node) => node.items) && !state.category) return null
  return (
    <nav className="catalog-categories gw-glass" aria-label="Item categories">
      <button type="button" className="catalog-disclosure" aria-expanded={open} aria-controls="catalog-category-list"
        onClick={() => setOpen((value) => !value)}>
        <span>Categories</span><Icon name="chevron" size={16} />
      </button>
      <ul id="catalog-category-list" className={open ? 'is-open' : undefined}>
        <li>{link('', 'All items', null, !state.category, 0)}</li>
        {render(categories, [])}
        {facets?.unclassified || state.category === 'unclassified'
          ? <li>{link('unclassified', 'Unclassified', facets?.unclassified ?? 0, state.category === 'unclassified', 0)}</li> : null}
      </ul>
    </nav>
  )
}

function categoryTitle(category, facets) {
  if (!category) return 'All items'
  if (category === 'unclassified') return 'Unclassified'
  let level = facets?.categories || []
  const labels = []
  for (const key of category.split('/')) {
    const node = level.find((entry) => entry.key === key)
    if (!node) break
    labels.push(node.label)
    level = node.subcategories
  }
  return labels.join(' › ') || 'Items'
}

// Where the pointer is over a card, from -1 to 1 each way, for the card's
// light and tilt (Items.css). Touch leaves cards still.
function followPointer(event) {
  if (event.pointerType !== 'mouse') return
  const card = event.target.closest?.('.catalog-result')
  if (!card) return
  const box = card.getBoundingClientRect()
  card.style.setProperty('--px', (((event.clientX - box.left) / box.width) * 2 - 1).toFixed(3))
  card.style.setProperty('--py', (((event.clientY - box.top) / box.height) * 2 - 1).toFixed(3))
}

// The end of the category path says the most: "Mail · Chest", not "Armor".
function itemKind(labels = []) {
  const named = labels.filter((label) => label !== 'Miscellaneous')
  return (named.length ? named : labels).slice(-2).join(' · ')
}

// The link is a still hitbox. Only its face inside moves, and the face does
// not take the pointer.
function Result({ item, href }) {
  const kind = itemKind(item.category)
  const level = item.requiredLevel > 0 ? `Req. level ${item.requiredLevel}` : ''
  const incomplete = !item.iconFileDataId || item.name === `Item ${item.itemId}`
  return (
    <li>
      <GameTooltipHover item={item}>
        <a className="catalog-result" href={href}>
          <span className="catalog-result__face gw-glass">
            <CatalogIcon item={item} size={44} />
            <span className="catalog-result__text">
              <span className={`catalog-result__name${item.qualityId == null ? '' : ` item-quality-${item.qualityId}`}`}>{item.name}</span>
              <span className="catalog-result__facts">
                {kind ? <span>{kind}</span> : null}
                {level ? <span>{level}</span> : null}
                {incomplete ? <span>Incomplete record</span> : null}
              </span>
            </span>
            <small>Item {item.itemId}</small>
          </span>
        </a>
      </GameTooltipHover>
    </li>
  )
}

export default function CatalogBrowse({ state, scope, facets, data, loading }) {
  const [view, setView] = useState(storedView)
  const choose = (next) => {
    setView(next)
    try { globalThis.localStorage?.setItem(VIEW_KEY, next) } catch { /* optional preference */ }
  }
  const filtered = isFiltered(state)
  const cleared = catalogLink(null, scope, { sort: state.sort, incomplete: state.incomplete })
  return (
    <div className="catalog-browse">
      <Categories state={state} scope={scope} facets={facets} />
      <div className="catalog-results-area">
        <Filters state={state} scope={scope} facets={facets} />
        <div className="catalog-heading">
          <h2>{categoryTitle(state.category, facets)}</h2>
          <p role="status">{loading ? 'Loading items…' : data?.total == null ? '' : `${data.total.toLocaleString()} item${data.total === 1 ? '' : 's'}`}</p>
          {filtered ? <a className="gw-link" href={cleared}>Clear filters</a> : null}
          <div className="catalog-views" role="group" aria-label="View">
            <button type="button" className="gw-tactile" aria-pressed={view === 'grid'} onClick={() => choose('grid')}>Grid</button>
            <button type="button" className="gw-tactile" aria-pressed={view === 'list'} onClick={() => choose('list')}>List</button>
          </div>
        </div>
        {data?.items.length ? (
          <ul className={`catalog-results catalog-results--${view}`} aria-busy={loading} onPointerMove={view === 'grid' ? followPointer : undefined}>
            {data.items.map((item) => <Result key={item.itemId} item={item} href={catalogLink(item.itemId, scope, state)} />)}
          </ul>
        ) : data && !loading ? (
          <p className="catalog-panel">{filtered ? 'No items match these filters.' : 'No items to show.'}
            {filtered && !state.incomplete && !state.q && facets?.incomplete ? ' Incomplete records are hidden.' : ''}</p>
        ) : null}
        {data && (state.after || data.nextAfter) ? (
          <nav className="catalog-pages" aria-label="Pages">
            {state.after ? <a className="gw-btn gw-tactile" href={catalogLink(null, scope, { ...state, after: '' })}>First page</a> : null}
            {data.nextAfter ? <a className="gw-btn gw-tactile catalog-next" href={catalogLink(null, scope, { ...state, after: data.nextAfter })}>Next items →</a> : null}
          </nav>
        ) : null}
      </div>
    </div>
  )
}
