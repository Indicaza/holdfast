// A character's gear wishlist (Loot/wishlistRepository.js semantics): one
// entry per item key, priorities high/normal/low, an item is acquired only
// on proof (owned, or a roll the game said was won) and stays on the list.
// Writes need the wishlist:write scope; entries an assistant adds are
// marked origin "ai_import", like the site's AI import.

import { deleteWishlistItem, patchWishlistItem, putWishlistItem, readWishlist } from "../../Loot/wishlistRepository.js";
import { PRIORITIES } from "../../Loot/lootModel.js";
import { SCOPES, ServiceError, invalidInput, limitExceeded, notFound, requireOwnedCharacter, requireScope, useDatabase } from "./context.js";
import { cursorScope, integerOrNull, pageOfList, selectFields, textOrNull } from "./paging.js";

export const WISHLIST_FIELDS = Object.freeze(["priority", "state", "acquiredBasis", "origin", "position", "qualityId", "slot", "sources", "evidence", "data"]);
export const WISHLIST_ACTIONS = Object.freeze(["add", "update", "remove"]);
export const ASSISTANT_ORIGIN = "ai_import";

function entryView(entry) {
  return {
    itemId: entry.itemId,
    itemKey: entry.itemKey,
    priority: entry.priority,
    state: entry.state,
    acquiredBasis: entry.acquiredBasis || null,
    origin: entry.origin,
    position: integerOrNull(entry.position),
    qualityId: integerOrNull(entry.item?.qualityId),
    slot: textOrNull(entry.item?.slot, 40),
    sources: (Array.isArray(entry.sources) ? entry.sources : []).slice(0, 3).map((source) => ({
      instanceId: integerOrNull(source.instanceId), confidence: source.confidence || null,
      data: { dungeon: textOrNull(source.dungeon, 120), source: textOrNull(source.source, 120) },
    })),
    evidence: {
      seenInLootWindowAt: entry.evidence?.seenInLootWindowAt ? new Date(entry.evidence.seenInLootWindowAt * 1000).toISOString() : null,
      wonAt: entry.evidence?.wonAt ? new Date(entry.evidence.wonAt * 1000).toISOString() : null,
      ownedCount: integerOrNull(entry.evidence?.ownedCount),
    },
    data: { name: textOrNull(entry.item?.name, 120) || "", note: textOrNull(entry.note, 200), sourceDungeon: textOrNull(entry.sourceDungeon, 120) },
  };
}

function ownedCharacter(ctx, characterId) {
  return useDatabase(ctx, (db) => requireOwnedCharacter(db, ctx, characterId));
}

export function getWishlist(ctx, { characterId, state, limit, cursor, fields } = {}) {
  requireScope(ctx, SCOPES.read);
  const character = ownedCharacter(ctx, characterId);
  if (state !== undefined && !["wanted", "acquired"].includes(state)) throw invalidInput("state must be wanted or acquired");
  const list = readWishlist({ memberId: ctx.actor.memberId, characterId: character.id });
  if (!list) throw notFound("character");
  const entries = list.items.filter((entry) => !state || entry.state === state).map(entryView);
  const page = pageOfList(entries, { cursor, limit, scope: cursorScope("get_wishlist", [character.id, state || ""]) });
  return {
    characterId: character.id,
    revision: list.revision,
    capacity: list.limit,
    ownershipKnown: Boolean(list.ownershipKnown),
    items: selectFields(page.items, fields, ["itemId", "itemKey"]),
    total: page.total,
    nextCursor: page.nextCursor,
    provenance: "observed",
  };
}

function itemKeyOf({ itemKey, itemId }) {
  if (itemKey) {
    const key = String(itemKey).trim();
    if (!/^i:\d+(:[sb][\d.-]+)*$/.test(key) || key.length > 120) throw invalidInput("itemKey must look like \"i:5191\"");
    return key;
  }
  const id = integerOrNull(itemId);
  if (!id || id < 1) throw invalidInput("itemId or itemKey is required");
  return `i:${id}`;
}

const STATUS_ERRORS = {
  invalid: () => invalidInput("the change is not valid (priority high/normal/low, note up to 140 characters)"),
  "unknown-item": () => invalidInput("the website has never seen this item; check the id with search_items"),
  full: () => limitExceeded("the wishlist is full (200 items)"),
};

// add: puts an item on the list (or updates the entry it already has).
// update: changes priority, note or state of an entry on the list.
// remove: takes an entry off the list; removing one that is not there is a
// no-op (status "absent"), so retries are safe.
export function updateWishlist(ctx, { characterId, action, itemId, itemKey, priority, note, state } = {}) {
  requireScope(ctx, SCOPES.wishlistWrite);
  if (!WISHLIST_ACTIONS.includes(action)) throw invalidInput(`action must be one of ${WISHLIST_ACTIONS.join(", ")}`);
  if (priority !== undefined && !PRIORITIES.includes(priority)) throw invalidInput(`priority must be one of ${PRIORITIES.join(", ")}`);
  const character = ownedCharacter(ctx, characterId);
  const key = itemKeyOf({ itemKey, itemId });
  const memberId = ctx.actor.memberId;
  const fields = { ...(priority !== undefined ? { priority } : {}), ...(note !== undefined ? { note } : {}) };
  let result;
  if (action === "add") result = putWishlistItem({ memberId, characterId: character.id, itemKey: key, origin: ASSISTANT_ORIGIN, ...fields });
  else if (action === "update") {
    if (state !== undefined && !["wanted", "acquired"].includes(state)) throw invalidInput("state must be wanted or acquired");
    if (!Object.keys(fields).length && state === undefined) throw invalidInput("update needs priority, note or state");
    result = patchWishlistItem({ memberId, characterId: character.id, itemKey: key, ...(state !== undefined ? { state } : {}), ...fields });
  } else result = deleteWishlistItem({ memberId, characterId: character.id, itemKey: key });

  if (result.status === "not-found") {
    if (action === "remove") return { characterId: character.id, action, itemKey: key, status: "absent", revision: readWishlist({ memberId, characterId: character.id })?.revision ?? 0, item: null };
    throw new ServiceError("not_found", "that item is not on this wishlist", { status: 404 });
  }
  if (STATUS_ERRORS[result.status]) throw STATUS_ERRORS[result.status]();
  const entry = (result.items || []).find((candidate) => candidate.itemKey === key);
  return { characterId: character.id, action, itemKey: key, status: result.status, revision: result.revision, item: entry ? entryView(entry) : null };
}
