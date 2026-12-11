// The actor's own characters, from the character read model: the list,
// one character's summary and stats, its equipment and its talents. Every
// value here was reported by the player's game client (provenance
// "observed") at the section's capture time.

import { readCharacterArmoryFromReadModel, readPlayerCharacterCards } from "../../Character/ReadModel/readModelReader.js";
import { ServiceError, requireOwnedCharacter, requireScope, SCOPES, useDatabase } from "./context.js";
import { cursorScope, finiteOrNull, integerOrNull, pageOfList, selectFields, textOrNull } from "./paging.js";

export const CHARACTER_FIELDS = Object.freeze(["className", "race", "spec", "level", "realm", "region", "isMain", "lastSeenAt", "data"]);

function characterSummary(card) {
  return {
    characterId: card.id,
    className: textOrNull(card.className, 40),
    race: textOrNull(card.race, 40),
    spec: textOrNull(card.spec, 60),
    level: integerOrNull(card.level),
    realm: textOrNull(card.realm, 96),
    region: textOrNull(card.region, 24),
    isMain: Boolean(card.isMain),
    lastSeenAt: card.lastSeenAt || null,
    data: { name: textOrNull(card.name, 96) || "" },
  };
}

export function listCharacters(ctx, { limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const cards = readPlayerCharacterCards(ctx.actor.memberId);
  const page = pageOfList(cards.map(characterSummary), { cursor, limit, scope: cursorScope("list_characters", null) });
  return { items: selectFields(page.items, fields, ["characterId"]), total: page.total, nextCursor: page.nextCursor, provenance: "observed" };
}

// The armory of one of the actor's characters; another player's character
// (or an unknown id) is not found.
function ownedArmory(ctx, characterId) {
  requireScope(ctx, SCOPES.read);
  const character = useDatabase(ctx, (db) => requireOwnedCharacter(db, ctx, characterId));
  const armory = readCharacterArmoryFromReadModel(character.id, { ownerId: ctx.actor.memberId });
  if (!armory) throw new ServiceError("no_data", "this character has no synced data yet", { status: 404 });
  return armory;
}

// Numbers only, flattened: { "health": 4670, "strength": 246, "crit.melee": 12.35 }.
// A stat object with an effective value (or a max) is that value.
function flattenStats(stats) {
  const out = {};
  const walk = (value, path, depth) => {
    if (Object.keys(out).length >= 80 || depth > 3) return;
    if (typeof value === "number" && Number.isFinite(value)) { out[path] = value; return; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const key of ["effective", "max"]) {
      if (typeof value[key] === "number" && Number.isFinite(value[key])) { out[path] = value[key]; return; }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "schemaVersion" || key === "typeId") continue;
      walk(child, path ? `${path}.${key}` : key, depth + 1);
    }
  };
  for (const [group, value] of Object.entries(stats && typeof stats === "object" ? stats : {})) {
    // "attributes.strength" reads better as "strength".
    walk(value, ["attributes", "resources", "offense", "defense"].includes(group) ? "" : group, 0);
  }
  return Object.fromEntries(Object.entries(out).map(([key, value]) => [key.replace(/^\./, ""), Math.round(value * 100) / 100]));
}

function freshnessOf(armory) {
  const sections = armory.freshness && typeof armory.freshness === "object" ? armory.freshness : {};
  return Object.fromEntries(Object.entries(sections).filter(([, at]) => typeof at === "string").slice(0, 20));
}

export function getCharacter(ctx, { characterId } = {}) {
  const armory = ownedArmory(ctx, characterId);
  const c = armory.character || {};
  return {
    character: {
      characterId: c.id,
      className: textOrNull(c.className, 40),
      race: textOrNull(c.race, 40),
      spec: textOrNull(c.spec, 60),
      level: integerOrNull(c.level),
      realm: textOrNull(c.realm, 96),
      region: textOrNull(c.region, 24),
      isMain: Boolean(c.isMain),
      data: { name: textOrNull(c.fullName || c.name, 96) || "", guildName: textOrNull(c.guildName, 96) },
    },
    stats: flattenStats(armory.stats),
    equippedItems: Array.isArray(armory.equipment) ? armory.equipment.filter((slot) => slot?.itemId).length : 0,
    talentPointsSpent: integerOrNull(armory.talents?.pointsSpent),
    professions: (Array.isArray(armory.professions) ? armory.professions : []).slice(0, 10).map((profession) => ({
      skill: integerOrNull(profession?.rank ?? profession?.skill ?? profession?.level), maxSkill: integerOrNull(profession?.maxRank ?? profession?.maxSkill),
      data: { name: textOrNull(profession?.name, 60) || "" },
    })),
    gameBuild: textOrNull(c.gameBuild, 80),
    observedAt: armory.capturedAt || c.lastSeenAt || null,
    freshness: freshnessOf(armory),
    provenance: "observed",
  };
}

// "ITEM_MOD_STRENGTH_SHORT" → "strength", "RESISTANCE0_NAME" → "armor".
function statName(key) {
  if (key === "RESISTANCE0_NAME") return "armor";
  return String(key).replace(/^ITEM_MOD_/, "").replace(/_SHORT$/, "").replace(/_NAME$/, "").toLowerCase();
}

function equipmentItem(slot) {
  const stats = slot?.stats && typeof slot.stats === "object" && !Array.isArray(slot.stats)
    ? Object.fromEntries(Object.entries(slot.stats).filter(([, value]) => typeof value === "number" && Number.isFinite(value)).slice(0, 30)
      .map(([key, value]) => [statName(key), value]))
    : {};
  const itemId = integerOrNull(slot.itemId);
  const suffix = integerOrNull(slot.suffixId);
  return {
    slot: textOrNull(slot.slot, 40),
    slotId: integerOrNull(slot.slotId),
    itemId,
    itemKey: suffix ? `i:${itemId}:s${suffix}` : `i:${itemId}`,
    qualityId: integerOrNull(slot.qualityId ?? slot.quality),
    itemLevel: integerOrNull(slot.itemLevel),
    requiredLevel: integerOrNull(slot.requiredLevel),
    enchantId: integerOrNull(slot.enchantId),
    durability: slot.durability && Number.isFinite(slot.durability.max) && slot.durability.max > 0
      ? { current: finiteOrNull(slot.durability.current), max: slot.durability.max } : null,
    stats,
    data: { name: textOrNull(slot.name, 120) || "", enchant: textOrNull(typeof slot.enchant === "string" ? slot.enchant : slot.enchant?.name, 120) },
  };
}

export function getEquipment(ctx, { characterId } = {}) {
  const armory = ownedArmory(ctx, characterId);
  const items = (Array.isArray(armory.equipment) ? armory.equipment : []).filter((slot) => slot && integerOrNull(slot.itemId)).slice(0, 30).map(equipmentItem);
  return {
    characterId: armory.character?.id,
    items,
    gameBuild: textOrNull(armory.character?.gameBuild, 80),
    observedAt: armory.freshness?.equipment || armory.capturedAt || null,
    provenance: "observed",
  };
}

function talentNode(node) {
  const entry = (Array.isArray(node?.entries) ? node.entries : []).find((candidate) => candidate?.selected || candidate?.isActiveEntry) || node?.entries?.[0] || {};
  return {
    nodeId: integerOrNull(node.id),
    treeId: integerOrNull(node.treeId),
    rank: integerOrNull(node.rank ?? entry.rank) ?? 0,
    maxRank: integerOrNull(node.maxRank ?? entry.maxRank),
    spellId: integerOrNull(entry.spellId),
    data: { name: textOrNull(entry.name ?? node.name, 120) || "", description: textOrNull(entry.description, 400) },
  };
}

// The talent build: points and the chosen talents (rank above zero); with
// `includeUnselected`, every talent of the tree, paged.
export function getTalentTree(ctx, { characterId, includeUnselected = false, limit, cursor } = {}) {
  const armory = ownedArmory(ctx, characterId);
  const talents = armory.talents && typeof armory.talents === "object" ? armory.talents : {};
  const nodes = (Array.isArray(talents.nodes) ? talents.nodes : []).map(talentNode).filter((node) => includeUnselected || node.rank > 0);
  const page = pageOfList(nodes, { cursor, limit: limit ?? 50, scope: cursorScope("get_talent_tree", [armory.character?.id, Boolean(includeUnselected)]) });
  return {
    characterId: armory.character?.id,
    treeIds: (Array.isArray(talents.treeIds) ? talents.treeIds : []).map(integerOrNull).filter((id) => id !== null).slice(0, 10),
    pointsSpent: integerOrNull(talents.pointsSpent),
    pointsAvailable: integerOrNull(talents.pointsAvailable),
    data: { specName: textOrNull(talents.name, 60) },
    nodes: page.items,
    total: page.total,
    nextCursor: page.nextCursor,
    gameBuild: textOrNull(armory.character?.gameBuild, 80),
    observedAt: armory.freshness?.talents || armory.capturedAt || null,
    provenance: "observed",
  };
}
