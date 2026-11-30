// Whether the guild surfaces (guild directory, registration, guild pages,
// Holdfast's own site, notifications) are shown. Off while Guildweaver is a
// solo, personal product; the code and data stay for when guilds return.
//
// The server decides (GUILDWEAVER_GUILD_FEATURES, backend/src/Features) and
// says so with a meta tag in index.html. The Vite dev server serves its own
// index.html, so local development can opt in with VITE_GUILD_FEATURES=true
// (or =holdfast).
//
// Modes: 'on' (every guild surface), 'holdfast' (only Holdfast's site) and 'off'.

function fromMeta(documentLike) {
  try {
    return documentLike?.querySelector?.('meta[name="guildweaver-guild-features"]')?.getAttribute('content')
  } catch {
    return null
  }
}

function fromViteEnv() {
  try {
    const value = import.meta.env?.VITE_GUILD_FEATURES
    return value === 'true' ? 'on' : value
  } catch {
    return null
  }
}

export function readGuildFeaturesMode(documentLike = globalThis.document) {
  return [fromMeta(documentLike), fromViteEnv()].find((mode) => mode === 'on' || mode === 'holdfast') || 'off'
}

export function readGuildFeatures(documentLike = globalThis.document) {
  return readGuildFeaturesMode(documentLike) === 'on'
}

// Read once: the setting cannot change while a page is open.
export const guildFeaturesMode = readGuildFeaturesMode()
export const guildFeaturesEnabled = guildFeaturesMode === 'on'
export const holdfastOnly = guildFeaturesMode === 'holdfast'

export function hasGuildPageAccess(session) {
  return session.authenticated && (!holdfastOnly || session.holdfastMember)
}
