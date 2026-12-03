// Attribution of observed loot (docs/observed-dungeon-loot.md, "Attribution").
// Pure, and without imports, so the telemetry validators of any module can
// use it.

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Attribution: how sure the observer is that a dropped item came from the
// creature it is reported under (docs/observed-dungeon-loot.md, "Attribution").
//   confirmed     the loot window tied the slot to that corpse's GUID
//                 (GetLootSourceInfo); only this links an item to a creature
//   uncertain     seen in the dungeon, but the creature is not pinned down
//   unattributed  seen in the dungeon with no source at all
// The add-on's older payloads say "loot_source_pairs" for the whole window,
// which means confirmed. A value this server does not know is uncertain:
// a newer add-on can never make an item a boss's drop by sending a word
// the server has not learned yet.
export const ATTRIBUTIONS = Object.freeze(["confirmed", "uncertain", "unattributed"]);
const CONFIRMED_WORDS = new Set(["confirmed", "loot_source_pairs", "loot_window_source_guid"]);
export const ATTRIBUTION_WORD = /^[a-z][a-z0-9_]{0,39}$/;

// A raw attribution (a word, or { confidence } / { level } / { basis }) as
// one of ATTRIBUTIONS, or null when nothing was said.
export function attributionOf(raw) {
  const value = isObject(raw) ? raw.confidence ?? raw.level ?? raw.basis : raw;
  if (value === undefined || value === null || value === "") return null;
  const word = String(value).trim().toLowerCase();
  if (CONFIRMED_WORDS.has(word)) return "confirmed";
  if (word === "unattributed" || word === "none") return "unattributed";
  return "uncertain";
}

// Whether a raw attribution is a shape the server accepts (any word or a
// small object): validation never rejects a window for a word it does not
// know; attributionOf decides what that word is worth.
export function validAttribution(raw) {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === "string") return ATTRIBUTION_WORD.test(raw.trim().toLowerCase());
  if (!isObject(raw)) return false;
  const value = raw.confidence ?? raw.level ?? raw.basis;
  return typeof value === "string" && ATTRIBUTION_WORD.test(value.trim().toLowerCase());
}

// A mob_loot payload's outputs split by attribution: an output's own
// `attribution` wins, else the payload's `attribution`, else the window's
// `capture.attribution`; nothing said at all is confirmed only when the
// window says loot_source_pairs (the add-on's contract since payload 1).
export function outputsByAttribution(payload) {
  const fallback = attributionOf(payload?.attribution) ?? attributionOf(payload?.capture?.attribution) ?? "uncertain";
  const confirmed = [];
  const unconfirmed = [];
  for (const output of Array.isArray(payload?.outputs) ? payload.outputs : []) {
    const level = attributionOf(output?.attribution) ?? fallback;
    (level === "confirmed" ? confirmed : unconfirmed).push(output);
  }
  return { confirmed, unconfirmed };
}
