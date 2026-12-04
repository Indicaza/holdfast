export function followGuildCardPointer(event) {
  if (event.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

  const card = event.currentTarget
  const rect = card.getBoundingClientRect()
  const x = (event.clientX - rect.left) / rect.width
  const y = (event.clientY - rect.top) / rect.height
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    resetGuildCardPointer(event)
    return
  }

  card.style.setProperty('--holdfast-pointer', `${x * 100}% ${y * 100}%`)
  card.style.setProperty('--holdfast-light-opacity', '0.025')
  card.style.setProperty('--holdfast-tilt-x', `${(0.5 - y) * 2}deg`)
  card.style.setProperty('--holdfast-tilt-y', `${(x - 0.5) * 2}deg`)
}

export function resetGuildCardPointer(event) {
  for (const property of ['--holdfast-pointer', '--holdfast-light-opacity', '--holdfast-tilt-x', '--holdfast-tilt-y']) {
    event.currentTarget.style.removeProperty(property)
  }
}
