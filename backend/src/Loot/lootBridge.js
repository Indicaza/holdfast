// What the Guildweaver bridge writes into the add-on for loot alerts: the
// account's character wishlists and a short list of valuable Bind-on-Equip
// items per auction house. One bounded document (contract: schemaVersion 1,
// contractVersion 2, docs/DUNGEON_LOOT.md):
//
//   revision     the account's wishlist counter: it only moves when a
//                wishlist changes
//   digest       a hash of everything but generatedAt: the bridge rewrites
//                the add-on's file only when this changes, so a wishlist
//                edit reaches the game whether or not quests changed
//   characters   each with the add-on's own ids for it (aliases), so the
//                add-on can tell which list is the logged-in character's.
//                Characters with a wanted item come first when the account
//                has more than fit; the list itself is ordered by id, so
//                playing another character does not rewrite the file.
//                Each wished-for item says where it drops (`instanceId`, the
//                dungeon the player picked it for, and up to three
//                `sources`: dungeon and boss, from the loot catalog and the
//                Atlas reference data)
//   boe          per market: item key, estimated value, when it was
//                observed, confidence
//   auctionCapture  whether the add-on may capture Auction House scans:
//                { enabled: false }, or { enabled: true, expiresAt, markets }
//                with the account's in-game markets (each character's own
//                faction house and the neutral one) where addon ingestion
//                is effectively on (controls, rollout, archive hold, storage
//                gate). It expires in days, so a stale file turns capture
//                off on its own. The add-on only reads it at login.
//
// Only items still wanted are sent. Everything is capped: a bad day on the
// server can never write an unbounded file into the game folder.

import { createHash } from "node:crypto";

import { withGuildTransaction } from "../Data/database.js";
import { factionForRace } from "../Dungeon/dungeonRunRepository.js";
import { ingestionDecision } from "../Market/marketIngestionPolicy.js";
import { readMarketIngestionState } from "../Market/marketIngestionState.js";
import { clientMarketKey } from "../Market/marketModel.js";
import { BOE_FLOOR_COPPER, BOE_MAX_AGE_SECONDS, BOE_MAX_MARKETS, boeWatchlistInDatabase, marketForCharacterInDatabase } from "./boeWatchlist.js";
import { lootSourcesForItemsInDatabase } from "./lootCatalogRepository.js";
import { CONFIDENCE_ORDER, MAX_NOTE, MAX_WISHLIST_ITEMS } from "./lootModel.js";
import { ownedCharacterInDatabase, readWishlistsForBridgeInDatabase, wishlistRevisionInDatabase } from "./wishlistRepository.js";

export const LOOT_BRIDGE_SCHEMA_VERSION = 1;
// Additions to schema 1 that older add-ons and bridges ignore: 2 adds
// item.instanceId and item.sources. The schema only moves for a change an
// older reader would get wrong.
export const LOOT_BRIDGE_CONTRACT_VERSION = 2;
export const MAX_BRIDGE_CHARACTERS = 20;
export const MAX_ITEM_SOURCES = 3;
const MAX_ALIASES = 8;
const MAX_LABEL = 80;

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

// Text cut to `max` UTF-16 units without splitting a surrogate pair, and
// without lone surrogates: those cannot be written as UTF-8, and a bridge
// that writes the add-on's file would never read it back as written.
export function bridgeText(value, max) {
  const clean = String(value ?? "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// The ids the add-on knows the character by: this device's own first (the
// installation the bridge writes into), then the newest. Ordered by when
// each was first seen, never by last use, so the list (and the file) stays
// the same from one sync to the next. The website's own id is only one of
// them when no alias was ever recorded (characters older than the alias
// ledger, whose website id is the add-on's id).
function addonIdsInDatabase(db, memberId, characterId, deviceId) {
  const aliases = tableExists(db, "guildweaver_character_aliases")
    ? db.prepare(`SELECT raw_character_id AS id FROM guildweaver_character_aliases WHERE member_id = ? AND character_id = ?
      ORDER BY (device_id = ?) DESC, first_seen_at DESC, raw_character_id`).all(memberId, characterId, String(deviceId ?? "")).map((row) => row.id)
    : [];
  const ids = [...new Set(aliases.filter((id) => id && id !== characterId))];
  return (ids.length ? ids : [characterId]).slice(0, MAX_ALIASES);
}

// Where each item drops, for the add-on: dungeon and boss, best evidence
// first. Sighting counts are left out (they move with every loot window)
// and the order is fixed, so the digest only moves when a source does.
function itemSourcesInDatabase(db, itemIds) {
  const rank = (confidence) => (CONFIDENCE_ORDER.includes(confidence) ? CONFIDENCE_ORDER.indexOf(confidence) : CONFIDENCE_ORDER.length);
  const byItem = new Map();
  for (const [itemId, list] of lootSourcesForItemsInDatabase(db, itemIds)) {
    const seen = new Set();
    const sources = [];
    for (const source of list) {
      if (source.confidence === "delisted" || source.sourceType === "quest" || !Number.isSafeInteger(source.instanceId) || source.instanceId < 1) continue;
      const entry = { instanceId: source.instanceId, dungeon: bridgeText(source.dungeon, MAX_LABEL), boss: bridgeText(source.source || "", MAX_LABEL),
        kind: bridgeText(source.sourceKind || "", 24), confidence: bridgeText(source.confidence || "", 24),
        ...(Number.isSafeInteger(source.npcId) && source.npcId > 0 ? { npcId: source.npcId } : {}) };
      const key = `${entry.instanceId}|${entry.boss.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(entry);
    }
    sources.sort((a, b) => rank(a.confidence) - rank(b.confidence) || a.instanceId - b.instanceId || (a.boss < b.boss ? -1 : a.boss > b.boss ? 1 : 0));
    byItem.set(itemId, sources.slice(0, MAX_ITEM_SOURCES));
  }
  return byItem;
}

export function lootSnapshotDigest({ revision, characters, boe, auctionCapture }) {
  return createHash("sha256").update(stable({ revision, characters, boe, ...(auctionCapture === undefined ? {} : { auctionCapture }) })).digest("hex").slice(0, 16);
}

export const AUCTION_CAPTURE_MAX_MARKETS = 16;
const AUCTION_CAPTURE_DAYS = 3;

// The add-on's Auction House capture switch for these characters. The
// expiry moves once a day (not every poll), so the digest stays stable.
export function auctionCaptureSwitch(characters, { now, state }) {
  if (!ingestionDecision(state, "addon").allowed) return { enabled: false };
  const markets = new Set();
  for (const character of characters) {
    const faction = factionForRace(character.race);
    for (const house of [...(faction ? [faction] : []), "neutral"]) {
      const marketKey = clientMarketKey({ region: character.region, realm: character.realm, faction: house });
      if (marketKey && ingestionDecision(state, "addon", { marketKey }).allowed) markets.add(marketKey);
    }
  }
  if (!markets.size) return { enabled: false };
  return { enabled: true, expiresAt: (Math.floor(now / 86400) + AUCTION_CAPTURE_DAYS) * 86400, markets: [...markets].sort().slice(0, AUCTION_CAPTURE_MAX_MARKETS) };
}

export function readLootBridgeSnapshot(memberId, { deviceId = "", now = Math.floor(Date.now() / 1000), ingestion = readMarketIngestionState() } = {}) {
  const member = String(memberId ?? "").trim();
  // Reconciling wishlists can mark items acquired: one transaction.
  return withGuildTransaction((db) => {
    // Which characters fit: those with a wanted item first, then the most
    // recently played. The document lists them by id, so playing another
    // character does not change it.
    const cards = tableExists(db, "character_cards");
    const ids = db.prepare(`SELECT c.id FROM characters c ${cards ? "LEFT JOIN character_cards k ON k.character_id = c.id" : ""}
      WHERE c.member_id = ?
      ORDER BY EXISTS (SELECT 1 FROM character_wishlist_items w WHERE w.member_id = c.member_id AND w.character_id = c.id AND w.state = 'wanted') DESC,
        ${cards ? "COALESCE(k.last_seen_at, '') DESC," : ""} c.sort_order, c.id LIMIT ?`)
      .all(member, MAX_BRIDGE_CHARACTERS).map((row) => row.id).sort();
    const owned = ids.map((id) => ownedCharacterInDatabase(db, member, id)).filter(Boolean);
    const wishlists = readWishlistsForBridgeInDatabase(db, member, owned, now);
    const sources = itemSourcesInDatabase(db, [...new Set(wishlists.flatMap(({ items }) => items.map((item) => item.itemId)))]);
    const markets = {};
    const characters = wishlists.map(({ character, revision, updatedAt, items }) => {
      const market = marketForCharacterInDatabase(db, character);
      if (market && !markets[market.marketKey] && Object.keys(markets).length < BOE_MAX_MARKETS) {
        markets[market.marketKey] = { name: market.name, items: boeWatchlistInDatabase(db, market.marketKey, { now }) };
      }
      return {
        id: character.id, name: character.name, realm: character.realm, region: character.region,
        aliases: addonIdsInDatabase(db, member, character.id, deviceId),
        marketKey: market && markets[market.marketKey] ? market.marketKey : null,
        wishlist: { revision, updatedAt, items: items.slice(0, MAX_WISHLIST_ITEMS).map(({ instanceId, ...item }) => ({
          ...item, note: bridgeText(item.note, MAX_NOTE), name: bridgeText(item.name, MAX_LABEL), source: bridgeText(item.source, MAX_LABEL),
          instanceId: Number.isSafeInteger(instanceId) && instanceId > 0 ? instanceId : null, sources: sources.get(item.itemId) || [] })) },
      };
    });
    const body = { revision: wishlistRevisionInDatabase(db, member).revision, characters,
      boe: { floorCopper: BOE_FLOOR_COPPER, maxAgeSeconds: BOE_MAX_AGE_SECONDS, markets },
      auctionCapture: auctionCaptureSwitch(wishlists.map(({ character }) => character), { now, state: ingestion }) };
    return { schemaVersion: LOOT_BRIDGE_SCHEMA_VERSION, contractVersion: LOOT_BRIDGE_CONTRACT_VERSION, generatedAt: now, digest: lootSnapshotDigest(body), ...body };
  });
}
