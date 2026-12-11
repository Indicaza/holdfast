import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { apiJson } from '../../Api/apiClient.js'
import { runAuthenticatedMutation } from '../../Auth/authenticatedMutation.js'
import { SessionContext } from '../../Auth/sessionContext.js'
import BossPortrait from './BossPortrait.jsx'

const EMPTY = new Map()
const RAIL_SIZE = 54
const PIN_SIZE = 32

// Moving boss pins by hand, for a site admin only: Edit turns it on; a boss
// is dragged from the encounter list (or a pin from the map) and dropped on
// the floor shown. Each drop is saved at once (the Content Studio's API) and
// shows straight away. Never offered to anyone else, and never in the Studio's
// preview.
//   instanceId: the game's instance ID, or null where editing is off.
export function useMapPinEditor({ instanceId, floorId }) {
  const session = useContext(SessionContext)
  const canEdit = Boolean(instanceId && session?.authenticated && session.hasPermission?.('site.admin'))
  // Edit mode and placements belong to one dungeon: another one starts clean.
  const [state, setState] = useState({ instanceId, editing: false, placed: EMPTY })
  const current = state.instanceId === instanceId ? state : { instanceId, editing: false, placed: EMPTY }
  const { editing, placed } = current
  const setPlaced = useCallback((change) => setState((prev) => {
    const base = prev.instanceId === instanceId ? prev : { instanceId, editing: false, placed: EMPTY }
    return { ...base, placed: change(base.placed) }
  }), [instanceId])
  const [drag, setDrag] = useState(null)
  const [message, setMessage] = useState('')
  const mapRef = useRef(null)
  const floorRef = useRef(floorId)
  const placedRef = useRef(placed)
  useEffect(() => { floorRef.current = floorId; placedRef.current = placed }, [floorId, placed])

  const save = useCallback(async (boss, pin, before) => {
    try {
      await runAuthenticatedMutation({
        request: () => apiJson(`/api/admin/atlas-studio/dungeons/${instanceId}/map-pins/${encodeURIComponent(boss.key)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pin),
        }),
        refresh: session.refresh,
        reauthenticate: () => session.signIn(window.location.pathname + window.location.search),
      })
      setMessage(`${boss.name} saved.`)
    } catch {
      setPlaced((pins) => {
        const next = new Map(pins)
        if (before) next.set(boss.key, before)
        else next.delete(boss.key)
        return next
      })
      setMessage(`${boss.name} could not be saved.`)
    }
  }, [instanceId, session, setPlaced])

  // From a pointerdown on a boss in the list (fromRail) or a pin on the map.
  const startDrag = useCallback((event, boss, { fromRail = false } = {}) => {
    if (!editing || event.button > 0) return
    event.preventDefault()
    const rail = fromRail ? event.currentTarget.closest('.gw-jw-encounters')?.getBoundingClientRect() : null
    const at = (e) => ({ x: e.clientX, y: e.clientY })
    setDrag({ boss, rail, ...at(event) })
    const move = (e) => setDrag((value) => (value ? { ...value, ...at(e) } : value))
    const end = (e) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', cancel)
      setDrag(null)
      const frame = mapRef.current?.querySelector('.gw-dmap__frame')?.getBoundingClientRect()
      if (!frame || !floorRef.current || e.clientX < frame.left || e.clientX > frame.right || e.clientY < frame.top || e.clientY > frame.bottom) return
      const clamp = (value) => Math.min(1, Math.max(0, Math.round(value * 10000) / 10000))
      const pin = { floorId: floorRef.current, x: clamp((e.clientX - frame.left) / frame.width), y: clamp((e.clientY - frame.top) / frame.height) }
      const before = placedRef.current.get(boss.key) || null
      setPlaced((pins) => new Map(pins).set(boss.key, pin))
      save(boss, pin, before)
    }
    const cancel = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', cancel)
      setDrag(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', cancel)
  }, [editing, save, setPlaced])

  // Over the encounter list the dragged icon keeps the list's size; past it,
  // a pin's.
  const insideRail = drag?.rail && drag.x >= drag.rail.left && drag.x <= drag.rail.right && drag.y >= drag.rail.top && drag.y <= drag.rail.bottom
  // On the body: a panel's backdrop filter would otherwise hold a fixed box.
  const ghost = drag ? createPortal(
    <div className="gw-dmap-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden="true">
      <BossPortrait boss={drag.boss} size={insideRail ? RAIL_SIZE : PIN_SIZE} />
    </div>, document.body,
  ) : null

  return {
    canEdit, editing, placed, mapRef, ghost, message, draggingKey: drag?.boss.key || '',
    toggle: () => {
      setState((prev) => ({ ...(prev.instanceId === instanceId ? prev : { instanceId, placed: EMPTY }), editing: !editing }))
      setMessage('')
    },
    startDrag,
  }
}

// The atlas with an editor's unsaved-to-the-page placements laid over its
// journal map's pins.
export function withPlacedPins(atlas, placed) {
  const map = atlas?.journalMap
  if (!map || !placed.size) return atlas
  const pins = [...map.pins.filter((pin) => !placed.has(pin.bossKey)), ...[...placed].map(([bossKey, pin]) => ({ bossKey, ...pin }))]
  return { ...atlas, journalMap: { ...map, pins } }
}
