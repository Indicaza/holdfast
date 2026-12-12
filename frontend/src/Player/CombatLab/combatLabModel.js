// Combat Lab's formatting and mapping: pure functions over the
// /api/combat-lab responses (backend/src/CombatLab/services). Nothing here
// invents a number: a missing value stays missing and is said so.

export const COPPER_PER_GOLD = 10000
// The planner's own ceiling (upgradeService MAX_BUDGET_COPPER).
export const MAX_BUDGET_GOLD = 10_000_000
export const MAX_HORIZON = 10
export const DEFAULT_HORIZON = 5
export const SIM_LEVEL = 60
export const WOWSIMS_URL = 'https://github.com/wowsims/forever'

// The upgrade planner's objectives (backend upgrades/weights.js OBJECTIVES).
export const OBJECTIVES = Object.freeze([
  ['dps', 'Damage'],
  ['threat', 'Threat'],
  ['tank_ehp', 'Effective health'],
  ['damage_taken', 'Damage taken'],
  ['balanced', 'Balanced (damage and survival)'],
  ['leveling', 'Leveling'],
])

const PROVENANCE_LABELS = Object.freeze({
  observed: 'Observed',
  estimated: 'Estimate',
  simulated: 'Simulated',
  inferred: 'Inferred',
  reference: 'Reference',
})

const PROVENANCE_HELP = Object.freeze({
  observed: 'Read from your own combat log or game client.',
  estimated: 'Worked out from a weight model, not measured and not simulated.',
  simulated: 'From a simulation of your gear, not from play.',
  inferred: 'Worked out from observed values.',
  reference: 'From classic reference data.',
})

export function provenanceLabel(provenance) {
  return PROVENANCE_LABELS[provenance] || 'Unknown source'
}

export function provenanceHelp(provenance) {
  return PROVENANCE_HELP[provenance] || ''
}

export const KIND_LABELS = Object.freeze({
  boss: 'Boss',
  dungeon_trash: 'Dungeon trash',
  solo: 'Solo',
  pvp: 'PvP',
  unknown: 'Other',
})

const OUTCOMES = Object.freeze({
  kill: ['Kill', 'ok'],
  victory: ['Won', 'ok'],
  wipe: ['Wipe', 'bad'],
  death: ['Died', 'bad'],
  incomplete: ['Incomplete', 'quiet'],
  unknown: ['Unknown', 'quiet'],
})

export function kindLabel(kind) {
  return KIND_LABELS[kind] || KIND_LABELS.unknown
}

export function outcomeLabel(outcome) {
  return (OUTCOMES[outcome] || OUTCOMES.unknown)[0]
}

export function outcomeTone(outcome) {
  return (OUTCOMES[outcome] || OUTCOMES.unknown)[1]
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value)

// ---- Money -------------------------------------------------------------------

// A gold amount as typed ("150", "12.5", "1,000") to whole copper, or null
// when it is not an amount the planner accepts.
export function goldToCopper(input) {
  const text = String(input ?? '').trim().replace(/[,\s_]/g, '')
  if (!/^\d+(\.\d{0,4})?$/.test(text)) return null
  const gold = Number(text)
  if (!Number.isFinite(gold) || gold < 0 || gold > MAX_BUDGET_GOLD) return null
  return Math.round(gold * COPPER_PER_GOLD)
}

// "12g 4s 30c", leaving out leading zero coins; null for no amount.
export function formatCopper(copper) {
  if (!finite(copper)) return null
  const total = Math.max(0, Math.round(copper))
  const gold = Math.floor(total / COPPER_PER_GOLD)
  const silver = Math.floor((total % COPPER_PER_GOLD) / 100)
  const rest = total % 100
  const parts = []
  if (gold) parts.push(`${gold.toLocaleString('en-US')}g`)
  if (silver || (gold && rest)) parts.push(`${silver}s`)
  if (rest || !parts.length) parts.push(`${rest}c`)
  return parts.join(' ')
}

// ---- Numbers -------------------------------------------------------------------

export function formatNumber(value, digits = 0) {
  if (!finite(value)) return '—'
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

// "48 s", "1:36", "1:02:05".
export function formatDuration(ms) {
  if (!finite(ms) || ms < 0) return '—'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = String(seconds % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

export function formatWhen(iso, now = Date.now()) {
  const ms = Date.parse(iso || '')
  if (!Number.isFinite(ms)) return 'unknown time'
  const date = new Date(ms)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), hour: 'numeric', minute: '2-digit' })
}

// "Sample: 6 fights · 9.1 min"
export function sampleText(count, activeMinutes) {
  if (!finite(count)) return 'No sample'
  const fights = `${count} fight${count === 1 ? '' : 's'}`
  return finite(activeMinutes) ? `${fights} · ${formatNumber(activeMinutes, activeMinutes < 10 ? 1 : 0)} min` : fights
}

// The median DPS against the window before, or why there is no comparison.
export function trendText(trend, days = 30) {
  if (!trend || !trend.previousCount) return `No fights in the ${days} days before to compare with.`
  if (!finite(trend.dpsP50ChangePct)) return `Not enough to compare with the ${days} days before.`
  const sign = trend.dpsP50ChangePct > 0 ? '+' : trend.dpsP50ChangePct < 0 ? '−' : '±'
  const word = trend.direction === 'flat' ? ' (flat)' : ''
  return `${sign}${Math.abs(trend.dpsP50ChangePct)}% median DPS${word} vs the ${days} days before (${trend.previousCount} fight${trend.previousCount === 1 ? '' : 's'})`
}

// ---- Encounters ------------------------------------------------------------------

export function isComplete(completeness) {
  return Boolean(completeness && !completeness.missingStart && !completeness.missingEnd && completeness.playerIdentified !== false)
}

// What might make an encounter's numbers incomplete, in plain words.
export function completenessCaveats(completeness) {
  if (!completeness) return ['Completeness was not reported.']
  const out = []
  if (completeness.missingStart) out.push('The log starts after the fight began.')
  if (completeness.missingEnd) out.push('The log ends before the fight did.')
  if (completeness.playerIdentified === false) out.push('Your character could not be identified in every line.')
  if (completeness.advanced === false) out.push('Advanced combat logging was off, so some details are missing.')
  if (completeness.linesUnparsed > 0) out.push(`${formatNumber(completeness.linesUnparsed)} log line${completeness.linesUnparsed === 1 ? '' : 's'} could not be read.`)
  if (completeness.truncated > 0) out.push(`${formatNumber(completeness.truncated)} entr${completeness.truncated === 1 ? 'y was' : 'ies were'} cut to fit the summary.`)
  return out
}

// One row of the history list from an EncounterRow (listEncounters).
export function encounterRowView(row = {}) {
  const encounterName = row.encounter?.name || null
  const zoneName = row.zone?.name || null
  const rates = row.rates || {}
  return {
    key: row.encounterKey,
    title: encounterName || zoneName || kindLabel(row.kind),
    where: encounterName ? zoneName : null,
    kind: row.kind || 'unknown',
    kindLabel: kindLabel(row.kind),
    outcome: row.outcome || 'unknown',
    outcomeLabel: outcomeLabel(row.outcome),
    outcomeTone: outcomeTone(row.outcome),
    startedAt: row.startedAt || null,
    duration: formatDuration(row.durationMs),
    dps: finite(rates.dps) ? rates.dps : null,
    hps: finite(rates.hps) ? rates.hps : null,
    dtps: finite(rates.dtps) ? rates.dtps : null,
    deaths: finite(row.totals?.deaths) ? row.totals.deaths : 0,
    level: row.player?.level ?? null,
    complete: isComplete(row.completeness),
  }
}

// The abilities table: damage share of the encounter's own damage.
export function abilityRows(abilities = []) {
  const list = Array.isArray(abilities) ? abilities : []
  const total = list.reduce((sum, entry) => sum + (finite(entry?.damage) ? entry.damage : 0), 0)
  return list.map((entry, index) => ({
    key: `${entry.spellId ?? 'x'}-${index}`,
    name: entry.name || (entry.spellId ? `Spell ${entry.spellId}` : 'Melee'),
    pet: entry.pet === true,
    casts: entry.casts ?? null,
    hits: entry.hits ?? null,
    critPct: entry.hits ? Math.round((entry.crits / entry.hits) * 100) : null,
    damage: entry.damage ?? 0,
    healing: entry.healing ?? 0,
    share: total ? entry.damage / total : 0,
  }))
}

// ---- Upgrade planner -------------------------------------------------------------

const CAVEAT_LABELS = Object.freeze({
  listing_may_be_gone: 'The listing may be gone',
  stale_price: 'Price is over a day old',
  typical_price_not_listed_now: 'Not listed now: typical price',
  two_hand_replaces_off_hand: 'Replaces both hands',
  replaces_unvalued_effect: 'Replaces an item whose effect is not valued',
  replaces_enchanted_item: 'Replaces an enchanted item',
  dungeon_above_level: 'Dungeon is above your level',
  dungeon_below_level: 'Dungeon is below your level',
  quest_choice_reward: 'One of several quest rewards',
  not_in_forever_client_data: 'Not in the WoW Forever client data',
})

export function caveatLabel(code) {
  if (typeof code !== 'string' || !code) return ''
  return CAVEAT_LABELS[code] || code.replace(/_/g, ' ').replace(/^./, (first) => first.toUpperCase())
}

// "Auction House · seen 3 h ago", "Dungeon drop · Baron Rivendare,
// Stratholme", "Quest reward · …". `where` arrives as "Dungeon — Boss".
export function sourceLabel(source) {
  if (!source) return 'Source unknown'
  const where = source.data?.where || null
  switch (source.kind) {
    case 'auction':
      return source.seenAgo ? `Auction House · ${source.seenAgo}` : 'Auction House'
    case 'auction_typical':
      return `Auction House · typical price${source.seenAgo ? ` (${source.seenAgo})` : ''}`
    case 'dungeon': {
      if (!where) return 'Dungeon drop'
      const [dungeon, boss] = where.split(' — ')
      return `Dungeon drop · ${boss ? `${boss}, ${dungeon}` : dungeon}`
    }
    case 'quest':
      return where ? `Quest reward · ${where}` : 'Quest reward'
    default:
      return where || 'Source unknown'
  }
}

export function usefulLevelsText(item) {
  if (!item) return '—'
  if (item.lifetimeLevels === null || item.lifetimeLevels === undefined) return 'At the level cap'
  const levels = item.lifetimeLevels
  return `${levels} level${levels === 1 ? '' : 's'}${finite(item.usableAt) ? ` from ${item.usableAt}` : ''}`
}

// ItemLabel's item from a planner entry.
export function plannerItem(entry) {
  return { itemId: entry.itemId, name: entry.data?.name || `Item ${entry.itemId}`, qualityId: entry.qualityId ?? null,
    itemLevel: entry.itemLevel ?? null, requiredLevel: entry.requiredLevel ?? null }
}

// The frontier as rows for a stepped list: cost, value and the bar's width
// against the best point.
export function frontierRows(frontier = [], namesById = new Map()) {
  const list = Array.isArray(frontier) ? frontier : []
  const best = Math.max(0, ...list.map((point) => (finite(point.value) ? point.value : 0)))
  return list.map((point, index) => ({
    key: `${point.costCopper}-${index}`,
    cost: formatCopper(point.costCopper),
    value: point.value,
    width: best ? Math.max(2, Math.round((point.value / best) * 100)) : 0,
    items: (point.itemIds || []).map((id) => namesById.get(id) || `Item ${id}`),
  }))
}

// ---- Simulation ----------------------------------------------------------------

// Whether the engine can simulate this character, and if not, why.
export function simulationSupport(character) {
  if (!character) return { supported: false, reason: 'Choose a character to simulate.' }
  const isWarrior = String(character.className || '').toLowerCase() === 'warrior'
  const level = Number(character.level)
  if (!isWarrior && level !== SIM_LEVEL) return { supported: false, reason: `Simulations cover level ${SIM_LEVEL} Warriors only for now; ${character.name || 'this character'} is neither.` }
  if (!isWarrior) return { supported: false, reason: 'Simulations cover Warriors only for now; other classes are not wired to the engine yet.' }
  if (level !== SIM_LEVEL) return { supported: false, reason: `The engine simulates level ${SIM_LEVEL} only${Number.isFinite(level) ? `; ${character.name || 'this character'} is level ${level}` : ''}. "What should I buy" covers leveling with estimates.` }
  return { supported: true, reason: '' }
}

export const METRICS = Object.freeze([
  ['dps', 'DPS'],
  ['threat', 'Threat per second'],
  ['dtps', 'Damage taken per second'],
  ['tmi', 'TMI'],
])

export function metricRows(result) {
  const metrics = result?.metrics || {}
  return METRICS.filter(([name]) => metrics[name]).map(([name, label]) => ({ name, label, mean: metrics[name].mean, stdev: metrics[name].stdev }))
}

export function isOpenJob(job) {
  return Boolean(job && finite(job.pollAfterMs))
}

// Poll no sooner than the server asks, and not more than once a minute apart.
export function pollDelay(job) {
  return isOpenJob(job) ? Math.min(60_000, Math.max(1_000, job.pollAfterMs)) : null
}

export const ENGINE_INSTALL = 'Install the engine on your PC with `gw sim install`.'

// A plain line on why a job produced no numbers, when the Bridge is the cause.
export function bridgeHint(job) {
  if (!job) return ''
  const code = String(job.error?.code || '')
  if (/not_installed|engine_missing|no_engine|engine_unavailable/.test(code)) return `The simulation engine is not installed. ${ENGINE_INSTALL}`
  if (job.status === 'expired' || code === 'bridge_offline') {
    return `No Guildweaver Bridge picked this up within 10 minutes (bridge offline). Start the Bridge on your PC; if it is running, the engine may be missing. ${ENGINE_INSTALL}`
  }
  return ''
}

export const SIM_STATUS_LABELS = Object.freeze({
  queued: 'Waiting for your Bridge',
  claimed: 'Starting on your PC',
  running: 'Running on your PC',
  completed: 'Done',
  expired: 'Expired',
  unsupported: 'Not supported',
  timeout: 'Timed out',
  cancelled: 'Cancelled',
  failed: 'Failed',
})

export function simStatusLabel(status) {
  return SIM_STATUS_LABELS[status] || 'Unknown'
}

// ---- Errors ----------------------------------------------------------------------

// Combat Lab answers { error: { code, message } }; apiJson's message may be
// an object's text.
export function apiErrorMessage(error, fallback = 'Something went wrong. Try again in a moment.') {
  const body = error?.body?.error
  if (body && typeof body === 'object' && typeof body.message === 'string' && body.message) return body.message.replace(/^./, (first) => first.toUpperCase())
  if (error?.status === 429) return 'Too many requests right now. Try again in a minute.'
  return fallback
}

export function apiErrorCode(error) {
  const body = error?.body?.error
  return body && typeof body === 'object' ? body.code || '' : ''
}

// ---- Wishlist ------------------------------------------------------------------

const WISHLIST_FAILURES = Object.freeze({
  invalid_input: 'not known to the website yet',
  limit_exceeded: 'the wishlist is full',
})

// addUpgradesToWishlist's results in one line: how many went on the list,
// and which did not and why.
export function wishlistSummary(results = [], namesById = new Map()) {
  const list = Array.isArray(results) ? results : []
  const failed = list.filter((entry) => Object.hasOwn(WISHLIST_FAILURES, entry.status) || /_/.test(String(entry.status || '')))
  const added = list.length - failed.length
  const parts = [added ? `Added ${added} item${added === 1 ? '' : 's'} to the wishlist.` : 'Nothing was added to the wishlist.']
  for (const entry of failed) {
    parts.push(`${namesById.get(entry.itemId) || `Item ${entry.itemId}`}: ${WISHLIST_FAILURES[entry.status] || String(entry.status).replace(/_/g, ' ')}.`)
  }
  return parts.join(' ')
}

const UNIT_LABELS = Object.freeze({
  score: 'score',
  effective_health: 'effective health',
  per_mille_less_damage_taken: '‰ less damage taken',
  per_mille_blend: '‰ (blend)',
})

export function unitLabel(unit) {
  return UNIT_LABELS[unit] || String(unit || '').replace(/_/g, ' ')
}
