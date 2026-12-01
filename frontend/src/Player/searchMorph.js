// The search palette grows out of the toolbar's search button and folds back
// into it. The glass moves and resizes from the button's key to the palette's
// place; what is on it keeps its size, so nothing stretches. The search icon
// starts where the button's is, and the button's label gives way to the field.

import { useLayoutEffect, useRef } from 'react'

const OPEN = { duration: 340, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' }
// Closing plays the same frames backwards. Its curve is the opening one turned
// around, so the glass settles into the button rather than hitting it.
const CLOSE = { duration: 260, easing: 'cubic-bezier(0.8, 0, 0.8, 0.3)' }
// The button's key sits this far inside it (--key-inset in .gw-tactile).
const KEY_INSET = 1

function canAnimate(element) {
  return typeof element?.animate === 'function' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

// The button's key on screen, or null when the button is not.
function keyRect(trigger) {
  const rect = trigger?.isConnected ? trigger.getBoundingClientRect() : null
  if (!rect?.width || rect.bottom <= 0 || rect.top >= window.innerHeight) return null
  return { left: rect.left + KEY_INSET, top: rect.top + KEY_INSET, width: rect.width - 2 * KEY_INSET, height: rect.height - 2 * KEY_INSET }
}

function hide(element) {
  element.style.opacity = '0'
  return () => { element.style.opacity = '' }
}

function morph(layer, trigger) {
  const part = (name) => layer.querySelector(`[data-morph="${name}"]`)
  const surface = part('surface')
  const animations = []
  const add = (element, keyframes) => {
    if (element) animations.push(element.animate(keyframes, { ...OPEN, fill: 'both' }))
  }

  add(part('scrim'), { opacity: [0, 1] })
  const from = keyRect(trigger)
  if (!from) {
    add(surface, { opacity: [0, 1], transform: ['translateY(0.5rem)', 'none'] })
    return animations
  }

  const to = surface.getBoundingClientRect()
  const icon = trigger.querySelector('.gw-icon').getBoundingClientRect()
  const fieldIcon = part('icon').getBoundingClientRect()
  const x = icon.left - from.left - (fieldIcon.left - to.left)
  const y = icon.top - from.top - (fieldIcon.top - to.top)
  const key = getComputedStyle(trigger)
  const glass = getComputedStyle(surface)
  add(surface, {
    transform: [`translate(${from.left - to.left}px, ${from.top - to.top}px)`, 'translate(0, 0)'],
    width: [`${from.width}px`, `${to.width}px`],
    height: [`${from.height}px`, `${to.height}px`],
    borderRadius: [key.borderTopLeftRadius, glass.borderTopLeftRadius],
    backgroundColor: [key.getPropertyValue('--key').trim() || glass.backgroundColor, glass.backgroundColor],
  })
  add(part('head'), { transform: [`translate(${x}px, ${y}px)`, 'translate(0, 0)'] })
  add(part('field'), [{ backgroundColor: 'transparent', borderColor: 'transparent', boxShadow: 'none' }, {}])
  add(part('face'), [{ opacity: 1 }, { opacity: 0, offset: 0.45 }, { opacity: 0 }])
  for (const element of layer.querySelectorAll('[data-morph="content"]')) {
    add(element, [{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }])
  }
  return animations
}

// Plays the transition whenever `open` changes. One that is interrupted turns
// back from where it is. `onClosed` runs once the palette is gone.
export function useSearchMorph({ open, layerRef, triggerRef, onClosed }) {
  const playing = useRef(null)
  const restoreTrigger = useRef(null)

  useLayoutEffect(() => {
    const layer = layerRef.current
    if (!layer) return undefined
    const trigger = triggerRef?.current
    let animations = playing.current
    if (animations) {
      for (const animation of animations) animation.reverse()
    } else {
      animations = canAnimate(layer) ? morph(layer, trigger) : []
      if (!open) {
        for (const animation of animations) {
          animation.effect.updateTiming(CLOSE)
          animation.finish()
          animation.reverse()
        }
      }
    }
    playing.current = animations

    // The button is the palette while it is open. It keeps its place and can
    // take focus back.
    if (open && trigger && !restoreTrigger.current) {
      const show = hide(trigger)
      restoreTrigger.current = () => {
        show()
        restoreTrigger.current = null
      }
    }

    let current = true
    const settle = () => {
      if (!current) return
      playing.current = null
      if (open) {
        // Back to the stylesheet, so the palette follows the window's size.
        for (const animation of animations) animation.cancel()
      } else {
        restoreTrigger.current?.()
        onClosed()
      }
    }
    if (animations.length) Promise.all(animations.map((animation) => animation.finished)).then(settle, () => {})
    else settle()
    return () => { current = false }
  }, [open, layerRef, triggerRef, onClosed])

  useLayoutEffect(() => () => restoreTrigger.current?.(), [])
}
