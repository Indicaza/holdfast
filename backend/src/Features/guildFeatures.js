// The guild surfaces (guild directory, registration, guild pages, Holdfast's
// own site) are switched off while Guildweaver is a solo, personal product.
// Their data and code stay; this one switch hides them. Set
// GUILDWEAVER_GUILD_FEATURES=true to bring them back, or =holdfast for only
// Holdfast's site and existing member features. Multi-guild pages and APIs
// stay off in Holdfast mode.
//
// Read on every request, so tests and operators can flip it without a
// rebuild. The frontend learns the setting from a meta tag the server adds
// to index.html (Production/frontend.js).

const ENABLED = /^(1|true|on|yes)$/i;

// 'on' (every guild surface), 'holdfast' (only Holdfast's site) or 'off'.
export function guildFeaturesMode(env = process.env) {
  const value = String(env.GUILDWEAVER_GUILD_FEATURES || "").trim();
  if (/^holdfast$/i.test(value)) return "holdfast";
  return ENABLED.test(value) ? "on" : "off";
}

export function guildFeaturesEnabled(env = process.env) {
  return guildFeaturesMode(env) === "on";
}

// Guild-only API routes answer 404 while the switch is off, as if they did
// not exist.
export function requireGuildFeatures(req, res, next) {
  if (guildFeaturesEnabled()) {
    next();
    return;
  }
  res.status(404).json({ error: "not_found" });
}
