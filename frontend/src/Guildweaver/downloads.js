export const guildweaverDownloads = Object.freeze([
  Object.freeze({
    id: 'windows',
    os: 'windows',
    label: 'Windows',
    detail: 'Installer',
    href: '/guildweaver/download/windows',
    checksumHref: '/guildweaver/download/windows/sha256',
  }),
  Object.freeze({
    id: 'macos',
    os: 'macos',
    label: 'macOS',
    detail: 'Intel & Apple Silicon',
    href: '/guildweaver/download/macos',
    checksumHref: '/guildweaver/download/macos/sha256',
  }),
  Object.freeze({
    id: 'linux-x64',
    os: 'linux',
    label: 'Linux',
    detail: 'x64 · manual package',
    href: '/guildweaver/download/linux-x64',
    checksumHref: '/guildweaver/download/linux-x64/sha256',
  }),
  Object.freeze({
    id: 'linux-arm64',
    os: 'linux',
    label: 'Linux',
    detail: 'ARM64 · manual package',
    href: '/guildweaver/download/linux-arm64',
    checksumHref: '/guildweaver/download/linux-arm64/sha256',
  }),
])

export const guildweaverRepositories = Object.freeze([
  Object.freeze({
    name: 'Guildweaver Website',
    href: 'https://github.com/Indicaza/holdfast',
    description: 'This website: the dashboard, sign-in, API and data boundaries.',
  }),
  Object.freeze({
    name: 'Guildweaver Bridge',
    href: 'https://github.com/Indicaza/guildweaver-bridge',
    description: 'The local companion that uploads your WoW data and keeps the addon updated.',
  }),
  Object.freeze({
    name: 'Guildweaver WoW Addon',
    href: 'https://github.com/Indicaza/guildweaver',
    description: 'The in-game addon that records supported character and gathering data.',
  }),
])

export function detectGuildweaverOs(navigatorLike = {}) {
  const platform = navigatorLike.userAgentData?.platform || navigatorLike.platform || ''
  const userAgent = navigatorLike.userAgent || ''
  const fingerprint = `${platform} ${userAgent}`.toLowerCase()

  // Guildweaver runs beside WoW, so a phone or tablet has no download of its
  // own. iPadOS reports itself as a Mac with a touchscreen.
  if (/android|iphone|ipad|ipod/.test(fingerprint)) return 'unknown'
  if (fingerprint.includes('mac') && navigatorLike.maxTouchPoints > 1) return 'unknown'
  if (fingerprint.includes('win')) return 'windows'
  if (fingerprint.includes('mac')) return 'macos'
  if (fingerprint.includes('linux') || fingerprint.includes('x11')) return 'linux'
  return 'unknown'
}

export function recommendedGuildweaverDownload(navigatorLike = {}) {
  const os = detectGuildweaverOs(navigatorLike)
  const preferredId =
    os === 'windows'
      ? 'windows'
      : os === 'macos'
        ? 'macos'
        : os === 'linux'
          ? 'linux-x64'
          : null

  return preferredId
    ? guildweaverDownloads.find((download) => download.id === preferredId) || null
    : null
}

export function guildweaverDownloadsForOs(os) {
  return guildweaverDownloads.filter((download) => download.os === os)
}
