import { useState } from 'react'

// The Journal's card light and tilt, shared by the dungeon cards and the
// Item Catalog. One delegated handler on the grid, at most one style write
// per frame, and only for a fine hovering pointer with motion allowed: the
// card reads --card-light, --card-tilt-x and --card-tilt-y from CSS.
const CAPABLE = '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)'
const PROPERTIES = ['--card-light', '--card-tilt-x', '--card-tilt-y']

function capable() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(CAPABLE).matches
}

function clear(card) {
  if (card) for (const property of PROPERTIES) card.style.removeProperty(property)
}

// Pointer handlers for a grid element: moves over any `selector` inside it
// light and tilt that card (by up to `tilt` degrees).
export function cardPointerHandlers(selector, { tilt = 1 } = {}) {
  let current = null
  let frame = 0
  let pending = null
  const paint = () => {
    frame = 0
    if (!pending) return
    const { card, x, y } = pending
    pending = null
    if (card !== current) clear(current)
    current = card
    if (!card) return
    card.style.setProperty('--card-light', `${(x * 100).toFixed(1)}% ${(y * 100).toFixed(1)}%`)
    card.style.setProperty('--card-tilt-x', `${((0.5 - y) * 2 * tilt).toFixed(2)}deg`)
    card.style.setProperty('--card-tilt-y', `${((x - 0.5) * 2 * tilt).toFixed(2)}deg`)
  }
  const schedule = (next) => {
    pending = next
    if (!frame) frame = window.requestAnimationFrame(paint)
  }
  return {
    onPointerMove(event) {
      if (event.pointerType !== 'mouse' || !capable()) return
      const card = event.target instanceof Element ? event.target.closest(selector) : null
      if (!card || !event.currentTarget.contains(card)) return schedule({ card: null })
      const bounds = card.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return undefined
      return schedule({ card, x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height })
    },
    onPointerLeave() {
      if (current || frame) schedule({ card: null })
    },
  }
}

// The handlers for one grid, made once per mount.
export function useCardPointer(selector, options) {
  const [handlers] = useState(() => cardPointerHandlers(selector, options))
  return handlers
}
