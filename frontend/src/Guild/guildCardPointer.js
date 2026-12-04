// The guild cards' pointer light and tilt, after the Dungeon Atlas cards:
// at most one style write per frame, and only for a fine hovering pointer
// with motion allowed. The card reads --holdfast-pointer, --holdfast-tilt-x
// and --holdfast-tilt-y from CSS; its hover rule turns the light on.
const CAPABLE = '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)'
const PROPERTIES = ['--holdfast-pointer', '--holdfast-tilt-x', '--holdfast-tilt-y']
const TILT = 1

let pending = null
let frame = 0

function paint() {
  frame = 0
  if (!pending) return
  const { card, x, y } = pending
  pending = null
  card.style.setProperty('--holdfast-pointer', `${(x * 100).toFixed(1)}% ${(y * 100).toFixed(1)}%`)
  card.style.setProperty('--holdfast-tilt-x', `${((0.5 - y) * 2 * TILT).toFixed(2)}deg`)
  card.style.setProperty('--holdfast-tilt-y', `${((x - 0.5) * 2 * TILT).toFixed(2)}deg`)
}

export function followGuildCardPointer(event) {
  if (event.pointerType !== 'mouse' || !window.matchMedia(CAPABLE).matches) return

  const card = event.currentTarget
  const rect = card.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))

  pending = { card, x, y }
  if (!frame) frame = window.requestAnimationFrame(paint)
}

export function resetGuildCardPointer(event) {
  const card = event.currentTarget
  if (pending?.card === card) pending = null
  for (const property of PROPERTIES) card.style.removeProperty(property)
}
