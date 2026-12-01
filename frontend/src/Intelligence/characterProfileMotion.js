export function animateCharacterProfile(panel, { bounds, scene, artworkHeight }) {
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  if (motion.matches || !bounds.width || !bounds.height || !panel.animate) return

  panel.style.animationName = 'none'
  const target = panel.getBoundingClientRect()
  const offsetX = bounds.left - target.left
  const offsetY = bounds.top - target.top

  const artwork = document.createElement('div')
  artwork.className = 'armory-card-entry'
  artwork.setAttribute('aria-hidden', 'true')
  if (scene) artwork.style.setProperty('--armory-entry-scene', `url("${scene}")`)
  artwork.style.setProperty('--armory-entry-artwork-height', `${(artworkHeight || bounds.height) / bounds.height * 100}%`)
  panel.append(artwork)

  const morph = panel.animate([
    {
      transform: `translate(${offsetX}px, ${offsetY}px) scale(${bounds.width / target.width}, ${bounds.height / target.height})`,
      borderRadius: '12px',
      transformOrigin: 'top left',
      easing: 'cubic-bezier(.2,.75,.25,1)',
    },
    { transform: 'translate(-.4%, -.4%) scale(1.008)', transformOrigin: 'top left', offset: .77, easing: 'ease-out' },
    { transform: 'none', transformOrigin: 'top left' },
  ], { duration: 360 })
  const reveal = artwork.animate([
    { opacity: 1 },
    { opacity: .75, offset: .26 },
    { opacity: 0, offset: .84 },
    { opacity: 0 },
  ], { duration: 360, easing: 'ease-out', fill: 'both' })

  function finish() {
    morph.cancel()
    reveal.cancel()
    artwork.remove()
    motion.removeEventListener('change', finish)
  }

  morph.addEventListener('finish', finish, { once: true })
  motion.addEventListener('change', finish)
  return finish
}
