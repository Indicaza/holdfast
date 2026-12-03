import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { classIdentity } from '../Intelligence/classIdentity.js'
import CharacterClassIcon from '../Intelligence/CharacterClassIcon.jsx'
import { useActiveCharacter } from './activeCharacter.js'
import { characterName } from './characterRoster.js'
import Tip from './Tooltip.jsx'
import { Icon } from './ui.jsx'

function classColor(character) {
  const identity = classIdentity(character?.className)
  return identity.iconFileId ? identity.color : 'var(--gw-dim)'
}

function Portrait({ character, size = 30 }) {
  const identity = classIdentity(character?.className)
  return (
    <span className="gw-charpick__portrait" style={{ '--class-color': classColor(character) }}>
      <CharacterClassIcon className={character?.className} iconFileId={identity.iconFileId} size={size} frameClass="gw-charpick__icon" />
    </span>
  )
}

function detail(character, withRealm) {
  return [character.level ? `Level ${character.level}` : '', character.className, withRealm ? character.realm : ''].filter(Boolean).join(' · ')
}

// Where the menu opens: under the picker, or beside it on the folded rail.
function placeMenu(trigger, collapsed) {
  const rect = trigger.getBoundingClientRect()
  const width = Math.max(rect.width, 248)
  const left = collapsed ? rect.right + 8 : rect.left
  const top = collapsed ? rect.top : rect.bottom + 6
  return {
    left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
    top: Math.max(8, top),
    width,
    maxHeight: Math.max(160, window.innerHeight - top - 12),
  }
}

// The sidebar's character: who the dashboard works for. One compact button
// with the class, name and level; its menu switches character and stars a
// main. Folded to the rail, only the class portrait shows.
export default function CharacterPicker({ status = 'ready', collapsed = false, serverName = '', manageHref = '' }) {
  const { character, characters, mainCharacterId, select, setMain } = useActiveCharacter()
  const [open, setOpen] = useState(false)
  const [spot, setSpot] = useState(null)
  const [layer, setLayer] = useState(null)
  const triggerRef = useRef(null)
  const menuRef = useRef(null)
  const menuId = useId()
  const ready = status === 'ready' && characters.length > 0

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    // Inside the app's frame, for its tokens; above the sidebar, which clips.
    setLayer(triggerRef.current.closest('.gw') || document.body)
    setSpot(placeMenu(triggerRef.current, collapsed))
  }, [open, collapsed])

  useEffect(() => {
    if (!open) return undefined
    const current = menuRef.current?.querySelector('[aria-current="true"]') || menuRef.current?.querySelector('button')
    current?.focus({ preventScroll: true })
    const onPointer = (event) => {
      if (!menuRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) setOpen(false)
    }
    const onResize = () => setOpen(false)
    document.addEventListener('pointerdown', onPointer)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  useEffect(() => { if (!ready) setOpen(false) }, [ready])

  function close({ focus = true } = {}) {
    setOpen(false)
    if (focus) triggerRef.current?.focus({ preventScroll: true })
  }

  function onMenuKey(event) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
    const rows = [...(menuRef.current?.querySelectorAll('.gw-charpick__choose') || [])]
    const index = rows.indexOf(document.activeElement)
    const next = rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]
    if (next) {
      event.preventDefault()
      next.focus()
    }
  }

  const name = character ? characterName(character) : ''
  const isMain = Boolean(character && character.id === mainCharacterId)
  let face
  if (status === 'loading') {
    face = <><span className="gw-charpick__portrait gw-charpick__portrait--empty" /><span className="gw-charpick__copy"><span className="gw-charpick__line" /><span className="gw-charpick__line gw-charpick__line--short" /></span></>
  } else if (!character) {
    face = (
      <>
        <span className="gw-charpick__portrait gw-charpick__portrait--empty"><Icon name="characters" size={16} /></span>
        <span className="gw-charpick__copy">
          <strong>{status === 'error' ? 'Characters unavailable' : 'No character yet'}</strong>
          <small>{status === 'error' ? 'Try again in a moment' : serverName ? `None synced on ${serverName}` : 'Sync one with Guildweaver'}</small>
        </span>
      </>
    )
  } else {
    face = (
      <>
        <Portrait character={character} />
        <span className="gw-charpick__copy">
          <strong>{name}{isMain ? <span className="gw-charpick__star" aria-hidden="true">★</span> : null}</strong>
          <small>{detail(character, false) || 'Class not synced yet'}</small>
        </span>
        <Icon name="sort" size={14} className="gw-charpick__caret" />
      </>
    )
  }

  const label = character ? `Active character: ${name}${isMain ? ' (main)' : ''}. Change character` : 'No active character'
  const tip = character ? [name, character.level ? `Level ${character.level}` : ''].filter(Boolean).join(' · ') : 'No active character'

  return (
    <div className="gw-charpick" style={{ '--class-color': character ? classColor(character) : 'var(--gw-dim)' }}>
      <Tip label={tip} side="right" disabled={!collapsed || open}>
        <button
          ref={triggerRef}
          type="button"
          className="gw-charpick__trigger gw-recessed"
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={!ready}
          aria-busy={status === 'loading' || undefined}
          onClick={() => setOpen((value) => !value)}
        >
          {face}
        </button>
      </Tip>
      {open && layer ? createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="dialog"
          aria-label="Choose your character"
          className="gw-charpick__menu gw-glass"
          style={spot ? { left: spot.left, top: spot.top, width: spot.width, maxHeight: spot.maxHeight } : { visibility: 'hidden' }}
          onKeyDown={onMenuKey}
        >
          <p className="gw-charpick__heading">{serverName || 'All servers'}</p>
          <ul className="gw-charpick__list" role="list">
            {characters.map((entry) => {
              const active = entry.id === character?.id
              const main = entry.id === mainCharacterId
              const entryName = characterName(entry)
              return (
                <li key={entry.id} className="gw-charpick__row" style={{ '--class-color': classColor(entry) }}>
                  <button
                    type="button"
                    className="gw-charpick__choose gw-tactile"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => { select(entry.id); close() }}
                  >
                    <Portrait character={entry} size={24} />
                    <span className="gw-charpick__copy">
                      <strong>{entryName}</strong>
                      <small>{detail(entry, !serverName) || 'Class not synced yet'}</small>
                    </span>
                    {active ? <Icon name="check" size={14} className="gw-charpick__check" /> : null}
                  </button>
                  <Tip label={main ? 'Your main' : 'Set as main'} side="left">
                    <button
                      type="button"
                      className="gw-charpick__main gw-tactile"
                      aria-pressed={main}
                      aria-label={main ? `${entryName} is your main. Clear main` : `Set ${entryName} as main`}
                      onClick={() => setMain(main ? '' : entry.id)}
                    >
                      <span aria-hidden="true">{main ? '★' : '☆'}</span>
                    </button>
                  </Tip>
                </li>
              )
            })}
          </ul>
          {manageHref ? (
            <a className="gw-charpick__manage gw-link" href={manageHref} onClick={() => close({ focus: false })}>
              Manage characters <Icon name="chevron" size={14} />
            </a>
          ) : null}
        </div>,
        layer,
      ) : null}
    </div>
  )
}

// Guests keep the same sidebar shape: the place where the server and the
// character would be says what signing in adds. Nothing personal is read.
export function GuestSelectors() {
  return (
    <div className="gw-side__guest gw-recessed">
      <span className="gw-charpick__portrait gw-charpick__portrait--empty"><Icon name="user" size={16} /></span>
      <span className="gw-charpick__copy">
        <strong>Browsing as a guest</strong>
        <small>Your server and characters appear here once you sign in.</small>
      </span>
    </div>
  )
}
