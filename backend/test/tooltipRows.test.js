import assert from "node:assert/strict";
import test from "node:test";

import { mergeItemDefinition } from "../src/Character/Telemetry/itemDefinitionCatalog.js";
import { publicItemDefinition } from "../src/GameData/publicGameDataModel.js";
import { isAddonRow, withoutAddonRows } from "../src/Items/tooltipRows.js";

// BagBrother's rows, as Guildweaver captured them.
const ADDON_ROWS = [
  { left: "|nTotal: |cffffffff6|r" },
  { left: "|A:raceicon-nightelf-male:16:16:0:0|a |cffc69b6dRook Smith|r",
    right: "|cffc69b6d1|Tinterface/addons/bagbrother/art/garrison_building_salvageyard:12:12:6:0|t|r" },
  { left: "|TInterface\\Glues\\Races:16:16|t Rook Two", right: "|cffc69b6d5|r|cffc0c0c0=3|T130716:12:12:6:0|t|r" },
];
const ITEM_ROWS = [
  { left: "Catacomb Cloak" },
  { left: "+2 Stamina" },
  { left: "Grave Set (2/5)" },
  { left: "Costs", right: "5|TInterface\\MoneyFrame\\UI-GoldIcon:0:0:2:0|t" },
  { left: "Sell Price: 2|TInterface\\MoneyFrame\\UI-SilverIcon:0:0:2:0|t" },
];
const tooltip = (lines, method = "SetHyperlink") => ({ source: "GameTooltip", method, rendered: true, complete: true, lines });

test("other add-ons' rows go and the item's own stay", () => {
  assert.deepEqual(withoutAddonRows([...ITEM_ROWS, { blank: true }, ...ADDON_ROWS]), ITEM_ROWS);
  assert.deepEqual(withoutAddonRows(undefined), []);
  assert.equal(isAddonRow({ left: "Rook", right: "16|TInterface\\AddOns\\BagBr" }), true);
});

test("public item definitions never name a player's characters, stored ones included", () => {
  const stored = publicItemDefinition({ itemId: 1, name: "Catacomb Cloak", tooltip: tooltip([...ITEM_ROWS, ...ADDON_ROWS]) }, { base: true });
  assert.equal(stored.tooltipLines.length, ITEM_ROWS.length);
  assert.doesNotMatch(JSON.stringify(stored), /Rook|bagbrother|raceicon|Total/i);

  // Saved before this filter, when only the color codes were taken out.
  const older = publicItemDefinition({ itemId: 1, name: "Catacomb Cloak", tooltipLines: [...ITEM_ROWS,
    { left: "|nTotal: 6", right: "" }, { left: "|A:raceicon-human-male:16:16:0:0|a Rook Smith", right: "16|T130716:12:12:6:0|t" }] }, { base: true });
  assert.equal(older.tooltipLines.length, ITEM_ROWS.length);
});

test("public tooltip line breaks do not join words", () => {
  const { tooltipLines } = publicItemDefinition({ itemId: 1, name: "Camp", tooltipLines: [{ left: "Use: Rest.\r\n\r\nRequires a Campfire." }] }, { base: true });
  assert.equal(tooltipLines[0].left, "Use: Rest.|n|nRequires a Campfire.");
});

test("add-on rows do not make a tooltip the richer one", () => {
  const polluted = { itemId: 1, tooltip: tooltip([ITEM_ROWS[0], ...ADDON_ROWS, ...ADDON_ROWS]) };
  const merged = mergeItemDefinition(polluted, new Map([["item:1", { itemId: 1, tooltip: tooltip(ITEM_ROWS) }]]));
  assert.deepEqual(merged.tooltipLines, ITEM_ROWS);
  assert.deepEqual(merged.tooltip.lines, ITEM_ROWS);
});
