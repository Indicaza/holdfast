import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { apiJson } from '../Api/apiClient.js'
import { PublicDataContext } from '../Api/publicData.js'
import { classIdentity } from '../Intelligence/classIdentity.js'
import { sourcesUrl } from '../Intelligence/Farming/farmingModel.js'
import { GameTooltipHover } from '../Intelligence/GameTooltip.jsx'
import { catalogLink, catalogRequest } from '../Items/catalogLinks.js'
import { navigate } from '../Navigation/navigation.js'
import WowIcon, { ItemIcon } from '../WowAssets/WowIcon.jsx'
import { paletteEntries } from './exploreModel.js'
import { mapUrl } from './Map/mapModel.js'
import { useSearchMorph } from './searchMorph.js'
import { Icon } from './ui.jsx'

const PUBLIC_API = '/api/game-data/v1'
// The same wait as World Atlas search, which asks the same public API.
const SEARCH_DELAY_MS = 250
// Public searches read a lot for each answer, so one letter is not enough.
const PUBLIC_MIN_LENGTH = 2
const ITEM_LIMIT = 6
const NO_RESULTS = Object.freeze({ query: null, sources: [], items: [], failed: false })

function isMac() {
  return /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '')
}

// What the search button says. The palette wears it too as it opens, so one
// turns into the other.
function SearchFace() {
  return (
    <>
      <span>Search</span>
      <kbd>{isMac() ? '⌘' : 'Ctrl'} K</kbd>
    </>
  )
}

// The search box in the toolbar: a button that becomes the command palette.
export function SearchTrigger({ ref, open, onOpen }) {
  return (
    <button ref={ref} type="button" className="gw-search-trigger gw-tactile" onClick={onOpen}
      aria-label="Search Guildweaver" aria-haspopup="dialog" aria-expanded={open} aria-keyshortcuts="Meta+K Control+K /">
      <Icon name="search" size={16} />
      <SearchFace />
    </button>
  )
}

// Each kind has its own mark: an item its game icon, a resource its
// profession, a creature a paw, a character its class, round.
function EntryIcon({ entry }) {
  const { kind, item, source, character } = entry
  if (kind === 'item') {
    return source
      ? <WowIcon iconFileId={item.iconFileDataId} itemId={item.itemId} label={entry.label} quality={item.qualityId} size={32} />
      : <PublicDataContext.Provider value={true}><ItemIcon item={item} size={32} /></PublicDataContext.Provider>
  }
  if (kind === 'character') {
    const { iconFileId } = classIdentity(character.className)
    if (iconFileId) return <WowIcon className="gw-palette__class" iconFileId={iconFileId} label={character.className} size={32} />
  }
  const glyph = { resource: source?.discipline, creature: 'creature', character: 'characters', view: entry.icon }[kind]
  return (
    <span className={`gw-palette__glyph gw-palette__glyph--${kind}${kind === 'resource' ? ` gw-disc--${source.discipline}` : ''}`}>
      <Icon name={glyph} size={17} />
    </span>
  )
}

function EntryName({ entry }) {
  if (entry.kind === 'item' && entry.item.qualityId != null) return <strong className={`gw-q${entry.item.qualityId}`}>{entry.label}</strong>
  if (entry.kind === 'character') return <strong style={{ color: classIdentity(entry.character.className).color }}>{entry.label}</strong>
  return <strong>{entry.label}</strong>
}

// The game versions with public items, newest first. Asked for once.
let scopesRequest = null
function newestScope() {
  scopesRequest ||= apiJson(`${PUBLIC_API}/scopes`, { credentials: 'omit' })
    .then((data) => data?.scopes?.[0] || null)
    .catch((error) => {
      scopesRequest = null
      throw error
    })
  return scopesRequest
}

async function searchItems(query, signal) {
  const scope = await newestScope()
  if (!scope || signal.aborted) return []
  const data = await apiJson(`${PUBLIC_API}${catalogRequest(scope, { q: query })}&limit=${ITEM_LIMIT}`, { signal, retry: false, credentials: 'omit' })
  return (data?.items || []).map((item) => ({ ...item, scope }))
}

// A search reads public game data for everyone. Only a signed-in player also
// asks for the drop rates, which need an account, and gets resources from
// there instead.
async function search(query, { publicData, signal }) {
  const sources = (url, options) => apiJson(url, { signal, retry: false, ...options }).then((data) => data?.sources || [])
  const searchable = query.length >= PUBLIC_MIN_LENGTH
  const [gathering, world, items] = await Promise.allSettled([
    publicData ? [] : sources(sourcesUrl({ query })),
    searchable ? sources(mapUrl({ discipline: publicData ? '' : 'loot' }, { publicData: true, search: query }), { credentials: 'omit' }) : [],
    searchable ? searchItems(query, signal) : [],
  ])
  const found = [...(gathering.value || []), ...(world.value || [])]
  // A drop already lists its item, with where it drops.
  const dropped = new Set(found.flatMap((source) => source.matches || []).map((match) => Number(match.itemId)))
  return {
    query,
    sources: found,
    items: (items.value || []).filter((item) => !dropped.has(item.itemId)),
    failed: [gathering, world, items].some((result) => result.status === 'rejected'),
  }
}

// What was found and whether a search is on its way. The last results stay up
// while the next search runs, so the list never blinks empty between
// keystrokes.
function useSearch(open, text, publicData) {
  const [results, setResults] = useState(NO_RESULTS)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    // Opening again starts over: the last search is not this one's answer.
    if (open) setResults(NO_RESULTS)
  }

  useEffect(() => {
    if (!open) return undefined
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      search(text, { publicData, signal: controller.signal })
        .then((found) => { if (!controller.signal.aborted) setResults(found) })
    }, text ? SEARCH_DELAY_MS : 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, text, publicData])

  return { results, searching: open && results.query !== text }
}

// `publicData` (a guest) searches public game data only. `onOpenSource`, when
// given, opens a source or drop where the reader is (the map opens its details
// over itself) instead of going to its page.
export default function CommandPalette({ open, onClose, triggerRef, characters = [], views = [], publicData = false, onOpenCharacter, onOpenSource }) {
  // On the page until it has folded back into the button.
  const [shown, setShown] = useState(open)
  const [input, setInput] = useState('')
  const [activeId, setActiveId] = useState(null)
  const layerRef = useRef(null)
  const inputRef = useRef(null)
  const closeRef = useRef(null)
  const listRef = useRef(null)
  const returnFocus = useRef(null)
  const chooseFirst = useRef(false)
  const followSelection = useRef(false)
  const listId = useId()
  if (open && !shown) {
    setShown(true)
    setInput('')
    setActiveId(null)
  }

  // Before the transition, which measures the page as this leaves it, and
  // before anything a result opens takes focus. Focus moves in the same tap
  // that opened the palette, or a phone would not bring up its keyboard. It
  // goes back here, not on cleanup: React refocuses the field after those,
  // because the palette is still on the page.
  useLayoutEffect(() => {
    if (!open) {
      const previous = returnFocus.current
      returnFocus.current = null
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
      return undefined
    }
    chooseFirst.current = false
    returnFocus.current = document.activeElement
    const { overflow } = document.body.style
    document.body.style.overflow = 'hidden'
    inputRef.current?.focus({ preventScroll: true })
    return () => { document.body.style.overflow = overflow }
  }, [open])

  const onClosed = useCallback(() => setShown(false), [])
  useSearchMorph({ open, layerRef, triggerRef, onClosed })

  const text = input.trim()
  const { results, searching } = useSearch(open, text, publicData)
  const entries = useMemo(() => paletteEntries({
    query: text,
    remoteQuery: results.query,
    sources: results.sources,
    items: results.items,
    itemHref: (item) => catalogLink(item.itemId, item.scope),
    characters,
    views,
    publicData,
  }), [text, results, characters, views, publicData])
  const groups = useMemo(() => {
    const found = []
    for (const entry of entries) {
      if (found.at(-1)?.label !== entry.group) found.push({ label: entry.group, entries: [] })
      found.at(-1).entries.push(entry)
    }
    return found
  }, [entries])
  const active = Math.max(0, entries.findIndex((entry) => entry.id === activeId))
  const activeEntry = entries[active]

  // Only the keyboard scrolls the list: the pointer is already on its row.
  useEffect(() => {
    if (!followSelection.current) return
    followSelection.current = false
    if (active === 0) listRef.current?.scrollTo?.({ top: 0 })
    else listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active, activeId])

  const choose = useCallback((entry) => {
    if (!entry) return
    onClose()
    if (entry.kind === 'character') onOpenCharacter(entry.character.id)
    else if (onOpenSource && entry.source) onOpenSource({ ...entry.source, itemKey: entry.kind === 'item' ? entry.item?.itemKey || '' : '' })
    else if (entry.href) navigate(entry.href)
  }, [onClose, onOpenCharacter, onOpenSource])

  useEffect(() => {
    if (!open || searching || !chooseFirst.current) return
    chooseFirst.current = false
    choose(entries[0])
  }, [open, searching, entries, choose])

  function type(value) {
    chooseFirst.current = false
    setInput(value)
    setActiveId(null)
    listRef.current?.scrollTo?.({ top: 0 })
  }

  function move(step) {
    if (!entries.length) return
    chooseFirst.current = false
    followSelection.current = true
    setActiveId(entries[(active + step + entries.length) % entries.length].id)
  }

  function onKeyDown(event) {
    // Keys that finish composing a character are not for the list.
    if (event.nativeEvent.isComposing) return
    const inField = event.target === inputRef.current
    if (event.key === 'Escape') {
      // Only the palette: a modal under it stays open.
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      ;(inField ? closeRef : inputRef).current?.focus()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter' && inField) {
      event.preventDefault()
      // Enter before the search has answered waits for it, rather than open
      // what the last one found. A row picked on purpose opens now.
      if (searching && !activeId && (!activeEntry || activeEntry.remote)) chooseFirst.current = true
      else choose(activeEntry)
    }
  }

  if (!shown) return null

  const status = searching ? 'Searching…'
    : results.failed ? 'Some results could not load.'
      : text ? `${entries.length} result${entries.length === 1 ? '' : 's'}` : ''
  let index = -1

  return createPortal(
    <PublicDataContext.Provider value={publicData}>
      <div className="gw-palette-layer" ref={layerRef} inert={!open}>
        {/* Pressing it would take focus from the button it goes back to. */}
        <div className="gw-palette-scrim" data-morph="scrim" onMouseDown={(event) => { event.preventDefault(); onClose() }} />
        <div
          className="gw-palette"
          role="dialog"
          aria-modal="true"
          aria-label="Search"
          onKeyDown={onKeyDown}
          onMouseDown={(event) => { if (event.target !== inputRef.current) event.preventDefault() }}
        >
          <div className="gw-palette__surface gw-glass" data-morph="surface">
            <div className="gw-palette__face" data-morph="face" aria-hidden="true"><SearchFace /></div>
            <div className="gw-palette__body">
              <div className="gw-palette__head" data-morph="head">
                <label className="gw-palette__field gw-recessed" data-morph="field">
                  <span className="gw-palette__icon" data-morph="icon"><Icon name="search" size={16} /></span>
                  <input
                    ref={inputRef}
                    data-morph="content"
                    value={input}
                    onChange={(event) => type(event.target.value)}
                    placeholder="Search items, resources, creatures"
                    aria-label="Search Guildweaver"
                    role="combobox"
                    aria-expanded={entries.length > 0}
                    aria-controls={listId}
                    aria-activedescendant={activeEntry ? `${listId}-${active}` : undefined}
                    aria-autocomplete="list"
                    autoComplete="off"
                    autoCapitalize="none"
                    enterKeyHint="go"
                    maxLength={100}
                    spellCheck={false}
                  />
                  {searching ? <span className="gw-palette__spinner" aria-hidden="true" /> : null}
                </label>
                <button ref={closeRef} type="button" className="gw-palette__close gw-tactile" data-morph="content" aria-label="Close search" onClick={onClose}>
                  <span aria-hidden="true">Esc</span>
                  <Icon name="close" size={17} />
                </button>
              </div>
              <div className="gw-palette__list" id={listId} role="listbox" ref={listRef} aria-label="Results" data-morph="content">
                {groups.map((group, groupIndex) => (
                  <div key={group.label} role="group" aria-labelledby={`${listId}-group-${groupIndex}`}>
                    <div className="gw-palette__group" id={`${listId}-group-${groupIndex}`} role="presentation">{group.label}</div>
                    {group.entries.map((entry) => {
                      index += 1
                      const selected = index === active
                      const content = (
                        <>
                          <EntryIcon entry={entry} />
                          <span className="gw-palette__copy">
                            <EntryName entry={entry} />
                            <small>{entry.detail}</small>
                          </span>
                        </>
                      )
                      return (
                        <div
                          key={entry.id}
                          id={`${listId}-${index}`}
                          role="option"
                          aria-selected={selected}
                          data-active={selected}
                          className="gw-palette__option"
                          // A list that scrolls under a still pointer moves nothing.
                          onMouseMove={(event) => { if (event.movementX || event.movementY) setActiveId(entry.id) }}
                          onClick={() => choose(entry)}
                        >
                          {entry.kind === 'item' ? <GameTooltipHover item={entry.item} anchor="parent" touch={false}>{content}</GameTooltipHover> : content}
                          <span className="gw-palette__type">{entry.type}</span>
                          <kbd className="gw-palette__go" aria-hidden="true">↵</kbd>
                        </div>
                      )
                    })}
                  </div>
                ))}
                {!entries.length && !searching ? (
                  <p className="gw-palette__empty">
                    {results.failed
                      ? 'Search could not load. Check your connection and try again.'
                      : text.length < PUBLIC_MIN_LENGTH
                        ? 'Keep typing to search.'
                        : <>Nothing matches “{text}”. Check the spelling, or try part of the name.</>}
                  </p>
                ) : null}
              </div>
              <footer className="gw-palette__foot" data-morph="content">
                <span className="gw-palette__keys" aria-hidden="true">
                  <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
                  <span><kbd>↵</kbd> open</span>
                </span>
                <span role="status">{status}</span>
              </footer>
            </div>
          </div>
        </div>
      </div>
    </PublicDataContext.Provider>,
    document.body,
  )
}
