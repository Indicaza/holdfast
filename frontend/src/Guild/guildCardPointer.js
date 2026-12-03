export function followGuildCardPointer(event) {
  if (
    event.pointerType !== 'mouse' ||
    !window.matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)').matches
  ) return

  const card = event.currentTarget
  const rect = card.getBoundingClientRect()
  const x = (event.clientX - rect.left) / rect.width
  const y = (event.clientY - rect.top) / rect.height
  card.style.setProperty('--holdfast-pointer', `${x * 100}% ${y * 100}%`)
  card.style.setProperty('--holdfast-tilt-x', `${(0.5 - y) * 1.5}deg`)
  card.style.setProperty('--holdfast-tilt-y', `${(x - 0.5) * 1.5}deg`)
}

export function resetGuildCardPointer(event) {
  for (const property of ['--holdfast-pointer', '--holdfast-tilt-x', '--holdfast-tilt-y']) {
    event.currentTarget.style.removeProperty(property)
  }
}
