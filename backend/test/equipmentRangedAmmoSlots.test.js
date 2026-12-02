import assert from "node:assert/strict";
import test from "node:test";

import { syncGuildweaverCharacter } from "../src/Character/characterSyncRepository.js";
import { readCharacterArmoryFromReadModel } from "../src/Character/ReadModel/readModelReader.js";
import { ingestTelemetry } from "../src/Character/Telemetry/ingestTelemetry.js";
import { CATALOG_SLOTS } from "../src/GameData/publicCatalog.js";
import { ingestCharacterIdentity } from "../testSupport/characterTelemetry.js";
import { memberIds, withHttpApp } from "../testSupport/httpHarness.js";

// Guildweaver (Classic era) sends the ranged slot (18: bows, guns, crossbows,
// wands, thrown weapons and relics) and the ammo slot (0) like every other
// equipment slot, already keyed by TelemetrySchema's normalized slot names.

const DEVICE = "device-ranged-slot";

function item(slot, slotId, itemId, name, equipLocation, { itemClass, itemSubclass, itemLevel = 50 } = {}) {
  return {
    slot, slotId, itemId, name, qualityId: 3, itemLevel, requiredLevel: 45, iconFileDataId: 135468,
    gemItemIds: [], bonusIds: [], itemClass, itemSubclass, equipLocation, bindType: 1, expansionId: 0,
    itemLink: `|cff0070dd|Hitem:${itemId}::::::::60:::::::|h[${name}]|h|r`, rawItemString: `item:${itemId}::::::::60:::::::`,
  };
}

const weapon = () => ({ id: 2, name: "Weapon" });
const WAND = item("ranged", 18, 13396, "Skul's Ghastly Touch", "INVTYPE_RANGEDRIGHT", { itemClass: weapon(), itemSubclass: { id: 19, name: "Wands" } });
const THROWN = item("ranged", 18, 13173, "Flightblade Throwing Axe", "INVTYPE_THROWN", { itemClass: weapon(), itemSubclass: { id: 16, name: "Thrown" } });
const IDOL = item("ranged", 18, 22398, "Idol of Rejuvenation", "INVTYPE_RELIC", { itemClass: { id: 4, name: "Armor" }, itemSubclass: { id: 8, name: "Idols" } });
const BOW = item("ranged", 18, 18713, "Rhok'delar, Longbow of the Ancient Keepers", "INVTYPE_RANGED", { itemClass: weapon(), itemSubclass: { id: 2, name: "Bows" } });
const ARROWS = item("ammo", 0, 11285, "Jagged Arrow", "INVTYPE_AMMO", { itemClass: { id: 6, name: "Projectile" }, itemSubclass: { id: 2, name: "Arrow" }, itemLevel: 40 });
const SWORD = item("main_hand", 16, 12940, "Dal'Rend's Sacred Charge", "INVTYPE_WEAPONMAINHAND", { itemClass: weapon(), itemSubclass: { id: 7, name: "One-Handed Swords" } });
const SHIELD = item("off_hand", 17, 12602, "Draconian Deflector", "INVTYPE_SHIELD", { itemClass: { id: 4, name: "Armor" }, itemSubclass: { id: 6, name: "Shields" } });
const SHIRT = item("shirt", 4, 6795, "White Swashbuckler's Shirt", "INVTYPE_BODY", { itemClass: { id: 4, name: "Armor" }, itemSubclass: { id: 0, name: "Miscellaneous" }, itemLevel: 1 });
const TABARD = item("tabard", 19, 5976, "Guild Tabard", "INVTYPE_TABARD", { itemClass: { id: 4, name: "Armor" }, itemSubclass: { id: 0, name: "Miscellaneous" }, itemLevel: 1 });

function equipmentStream(characterId, equipment, capturedAt) {
  return ingestTelemetry({
    deviceId: DEVICE,
    memberId: memberIds.member,
    idempotencyKey: `gw-${DEVICE}-equipment-${characterId}-${capturedAt}`,
    body: {
      streamKey: `equipment:${characterId}`,
      kind: "state",
      revision: capturedAt,
      envelope: { schemaVersion: 1, eventType: "equipment", capturedAt, characterId, realm: "Darkwing", region: "US", payloadSchemaVersion: 1,
        payload: { schemaVersion: 1, equipment } },
    },
    receivedAt: new Date(capturedAt * 1000 + 500).toISOString(),
  });
}

function bySlot(armory) {
  return Object.fromEntries(armory.equipment.map((entry) => [entry.slot, entry]));
}

test("the equipment stream keeps the ranged slot and ammo alongside every other slot", () =>
  withHttpApp(async () => {
    const rawId = "character-ranged-stream";
    ingestCharacterIdentity({ deviceId: DEVICE, memberId: memberIds.member, characterId: rawId });
    const result = equipmentStream(rawId, [SHIRT, SWORD, SHIELD, BOW, TABARD, ARROWS], 1791400000);
    assert.notEqual(result.status, "invalid", JSON.stringify(result));

    const armory = readCharacterArmoryFromReadModel(`guildweaver-id:${rawId}`);
    assert.deepEqual(armory.equipment.map((entry) => entry.slot).sort(), ["ammo", "main_hand", "off_hand", "ranged", "shirt", "tabard"]);
    const slots = bySlot(armory);
    assert.equal(slots.ranged.slotId, 18);
    assert.equal(slots.ranged.itemId, 18713);
    assert.equal(slots.ranged.equipLocation, "INVTYPE_RANGED");
    assert.equal(slots.ranged.itemSubclass.name, "Bows");
    assert.equal(slots.ammo.slotId, 0, "slot 0 is a real slot, not a missing one");
    assert.equal(slots.ammo.itemId, 11285);
    assert.equal(slots.ammo.equipLocation, "INVTYPE_AMMO", "ammo keeps its own rich fields, not another slot's");
    assert.equal(slots.ammo.itemClass.name, "Projectile");
    assert.equal(slots.off_hand.equipLocation, "INVTYPE_SHIELD");
    assert.equal(slots.shirt.equipLocation, "INVTYPE_BODY");
    assert.equal(slots.tabard.equipLocation, "INVTYPE_TABARD");
  }));

test("wands, thrown weapons and relics all arrive in the ranged slot of a character snapshot", () =>
  withHttpApp(async () => {
    for (const [index, ranged] of [WAND, THROWN, IDOL].entries()) {
      const rawId = `character-ranged-${index}`;
      const result = await syncGuildweaverCharacter({
        memberId: memberIds.member,
        deviceId: DEVICE,
        bridgeRevision: 1,
        receivedAt: "2026-12-01T12:00:00.000Z",
        snapshot: {
          schemaVersion: 3, capturedAt: 1791400000 + index, characterId: rawId, name: `Ranged${index}`, realm: "Darkwing", region: "US", level: 60,
          class: { id: 11, name: "Druid", token: "DRUID" }, race: { id: 4, name: "Night Elf", token: "NightElf" },
          equipment: [SWORD, ranged, ARROWS], professions: [],
        },
      });
      assert.equal(result.status, "created");
      const slots = bySlot(readCharacterArmoryFromReadModel(`guildweaver-id:${rawId}`));
      assert.equal(slots.ranged.itemId, ranged.itemId, ranged.name);
      assert.equal(slots.ranged.slotId, 18);
      assert.equal(slots.ranged.equipLocation, ranged.equipLocation);
      assert.equal(slots.ammo.slotId, 0);
      assert.equal(slots.main_hand.itemId, SWORD.itemId);
    }
  }));

test("the public catalog filters by every equippable inventory type, ammo and relics included", () => {
  const types = CATALOG_SLOTS.flatMap((slot) => slot.types);
  // Enum.InventoryType 1-26 and 28; 18 (bag) and 27 (quiver) are containers.
  for (const type of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20, 21, 22, 23, 24, 25, 26, 28]) {
    assert.ok(types.includes(type), `inventory type ${type} has a catalog slot`);
  }
  assert.deepEqual(CATALOG_SLOTS.find((slot) => slot.key === "ranged").types, [15, 25, 26]);
  assert.deepEqual(CATALOG_SLOTS.find((slot) => slot.key === "ammo").types, [24]);
  assert.equal(new Set(types).size, types.length, "each inventory type has one slot");
});
