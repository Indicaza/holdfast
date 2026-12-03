import { awaitsItemData, withoutAddonRows } from "../Items/tooltipRows.js";
import { gameBuildKey } from "./gameDataCatalog.js";
import { validAttribution } from "../Loot/lootAttribution.js";

// Resources found at their own fixed spots. Where one is says nothing about
// who found it, so one report is enough to publish its location. Creatures and
// open water are recorded where the player stood: one player's reports would
// trace their movements, so those need several contributors.
export const FIXED_RESOURCE_KINDS = Object.freeze(["herb-node", "ore-vein", "fishing-pool"]);
export const MIN_CONTRIBUTORS = 3;

// The HAVING condition for publishing a group of game_loot_observations rows,
// under the alias or table name `rows`. Each group must be of one source kind.
export function publishableSql(rows) {
  const fixedKinds = FIXED_RESOURCE_KINDS.map((kind) => `'${kind}'`).join(", ");
  return `(MAX(${rows}.source_kind) IN (${fixedKinds}) OR COUNT(DISTINCT ${rows}.contributor_key) >= ${MIN_CONTRIBUTORS})`;
}

// "||" is the game's escaped pipe, a "|" in the text: never the start of a
// color, reset or link, so each pattern below steps over it whole.
export function gameText(value, limit = 160) {
  if (typeof value !== "string") return "";
  if (/(?:^|[^|])(?:\|\|)*\|H(?!item:|spell:)/.test(value) || /(?:Player|Creature|GameObject)-\d|\b(?:crafted|created|made) by\b/i.test(value)) return "";
  return value.replace(/\|\||\|c[0-9a-f]{8}|\|r/gi, (match) => (match === "||" ? match : ""))
    .replace(/\|\||\|H(?:item|spell):[^|]*\|h([^|]*)\|h/g, (match, name) => (match === "||" ? match : name))
    .replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, limit);
}

export function gameInteger(value, min = 0, max = 2147483647) {
  if (value === null || value === undefined || typeof value === "boolean" || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

export function gameLocale(value) {
  if (typeof value !== "string") return "und";
  const match = value.match(/^([a-z]{2})_?([A-Z]{2})$/);
  return match ? `${match[1]}_${match[2]}` : "und";
}

export function gameContext(envelope) {
  return { gameBuild: gameBuildKey(envelope?.gameBuild), locale: gameLocale(envelope?.locale) };
}

function tooltipColor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const channels = ["r", "g", "b"].map((key) => Number(value[key]));
  if (!channels.every(Number.isFinite)) return null;
  const color = Object.fromEntries(["r", "g", "b"].map((key, index) => [key, Math.max(0, Math.min(1, channels[index]))]));
  if (value.a !== undefined && Number.isFinite(Number(value.a))) color.a = Math.max(0, Math.min(1, Number(value.a)));
  return color;
}

// Only a base-item hyperlink render becomes public item knowledge. Other
// add-ons can decorate that tooltip, so keep game facts but not their footer,
// transmog replacement, vendor estimates or inventory/character listings.
// Line breaks become the game's own "|n": gameText would join the words on
// either side of them.
function tooltipText(value, limit) {
  return gameText(typeof value === "string" ? value.replace(/\r\n?|\n/g, "|n") : value, limit);
}

function publicTooltipLines(raw) {
  const source = Array.isArray(raw?.tooltip?.lines) ? raw.tooltip.lines : Array.isArray(raw?.tooltipLines) ? raw.tooltipLines : [];
  // A render still waiting for the item's data says nothing about it.
  if (awaitsItemData(source.slice(0, 40))) return [];
  const lines = [];
  let skipTransmogName = false;
  for (const line of withoutAddonRows(source.slice(0, 40))) {
    if (!line || typeof line !== "object") continue;
    const left = tooltipText(line.left ?? line.leftText ?? line.text, 600);
    const right = tooltipText(line.right ?? line.rightText, 300);
    if (/^transmogrified to:?\s*$/i.test(left)) {
      skipTransmogName = true;
      continue;
    }
    if (skipTransmogName && (left || right)) {
      skipTransmogName = false;
      continue;
    }
    if (/^(?:vendor\s*x\s*\d+|inventory\b|total:\s*\d+)/i.test(left)) break;
    if (line.sellPrice === true || (/^sell price:\s*$/i.test(left) && !right)) {
      lines.push({ sellPrice: true });
      continue;
    }
    if (line.blank === true && !left && !right) {
      lines.push({ blank: true });
      continue;
    }
    if (!left && !right) continue;
    const row = { left, right };
    const leftColor = tooltipColor(line.leftColor ?? line.color);
    const rightColor = tooltipColor(line.rightColor);
    if (leftColor) row.leftColor = leftColor;
    if (rightColor) row.rightColor = rightColor;
    const offset = gameInteger(line.offset ?? line.leftOffset, 1, 64);
    if (offset !== null) row.offset = offset;
    lines.push(row);
  }
  while (lines[0]?.blank) lines.shift();
  while (lines.at(-1)?.blank) lines.pop();
  return lines;
}

export function publicItemDefinition(raw = {}, { base = false } = {}) {
  const itemId = gameInteger(raw?.itemId, 1);
  if (!itemId) return null;
  const item = { itemId, name: gameText(raw.name) || `Item ${itemId}`,
    qualityId: gameInteger(raw.qualityId, 0, 8), iconFileDataId: gameInteger(raw.iconFileDataId, 1) };
  if (!base) return item;
  for (const key of ["itemLevel", "requiredLevel", "stackCount", "sellPrice", "bindType", "expansionId", "setId"]) {
    const value = gameInteger(raw[key]);
    if (value !== null) item[key] = value;
  }
  item.equipLocation = gameText(raw.equipLocation, 48);
  for (const key of ["itemClass", "itemSubclass"]) item[key] = { id: gameInteger(raw[key]?.id), name: gameText(raw[key]?.name, 80) };
  item.stats = Object.fromEntries(Object.entries(raw.stats || {}).filter(([key, value]) => /^ITEM_MOD_[A-Z_]+$/.test(key) && Number.isFinite(value)).slice(0, 32));
  item.tooltipLines = publicTooltipLines(raw);
  item.descriptionBasis = "base_item_id";
  return item;
}

// The add-on's own word on the window (optional; older add-ons send none):
// complete or partial, why partial, and how many slots it had.
function validInspection(capture) {
  if (capture.inspection === undefined) return capture.partialReason === undefined && capture.slotCount === undefined;
  if (!["complete", "partial"].includes(capture.inspection)) return false;
  if (capture.partialReason !== undefined && capture.partialReason !== null
    && !(capture.inspection === "partial" && typeof capture.partialReason === "string" && /^[a-z-]{1,40}$/.test(capture.partialReason))) return false;
  return capture.slotCount === undefined || (Number.isInteger(capture.slotCount) && capture.slotCount >= 0 && capture.slotCount <= 200);
}

export function validMobLoot({ kind, envelope, payloadSchemaVersion }) {
  const payload = envelope?.payload;
  const source = payload?.source;
  const parts = typeof source?.guid === "string" ? source.guid.split("-") : [];
  return kind === "event" && Number(payloadSchemaVersion ?? payload?.schemaVersion) === 1 && payload?.schemaVersion === 1
    && payload.activity === "corpse_loot" && source?.kind === "creature"
    && typeof source.guid === "string" && source.guid.length <= 128 && /^(Creature|Vehicle)-[0-9]+-[0-9]+-[0-9]+-[0-9]+-[0-9]+-[0-9a-fA-F]+$/.test(source.guid)
    && gameInteger(source.npcId, 1) !== null && Number(parts[5]) === source.npcId
    && Boolean(gameContext(envelope).gameBuild && gameText(envelope.realm, 96) && gameText(envelope.region, 16))
    // Any attribution word is accepted (Loot/lootAttribution.js decides what
    // it is worth); only "loot_source_pairs" or "confirmed" ties an item to
    // this corpse.
    && typeof payload?.capture?.attribution === "string" && validAttribution(payload.capture.attribution)
    && validAttribution(payload.attribution) && payload.capture.visibility === "visible_to_observer"
    && payload.capture.yieldBasis === "loot_window" && validInspection(payload.capture)
    // No items is a window too, but only when the add-on says it saw the whole of it.
    && Array.isArray(payload.outputs) && (payload.outputs.length > 0 || payload.capture.inspection === "complete") && payload.outputs.length <= 200
    && new Set(payload.outputs.map((entry) => gameInteger(entry?.itemId, 1))).size === payload.outputs.length
    && payload.outputs.every((output) => gameInteger(output?.itemId, 1) !== null && gameInteger(output.quantity, 1, 100000) !== null
      && validAttribution(output.attribution));
}

export function validGameItem({ kind, envelope, payloadSchemaVersion }) {
  return kind === "state" && Number(payloadSchemaVersion) === 1 && envelope?.payload?.basis === "base_item_id"
    && envelope.payload.schemaVersion === 1 && Boolean(gameContext(envelope).gameBuild)
    && envelope.payload.reference === `item:${gameInteger(envelope.payload.item?.itemId, 1)}`
    && envelope.payload.item?.itemLink === undefined
    && envelope.payload.item?.tooltip?.source === "GameTooltip" && envelope.payload.item.tooltip.method === "SetHyperlink"
    && envelope.payload.item.tooltip.complete === true && envelope.payload.item.tooltip.rendered === true
    && Boolean(publicItemDefinition(envelope.payload.item)) && Boolean(gameText(envelope.payload.item?.name));
}
