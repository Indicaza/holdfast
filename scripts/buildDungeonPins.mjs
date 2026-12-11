#!/usr/bin/env node
// Writes backend/src/Atlas/data/sources/journal-maps-supplement.json
// (docs/dungeon-maps-plan.md): floors for instances the add-on has no map for
// and pins for bosses Blizzard's journal did not place.
//
//   node scripts/buildDungeonPins.mjs --tables DIR [--report]
//
// --tables holds wago.tools DB2 exports (UiMapArtTile, UiMapXMapArt,
// UiMapAssignment, UiMapGroupMember) of the Classic build in TABLE_BUILD,
// fetched when missing.
//
// A pin is the boss's AzerothCore spawn (median of its spawns in that
// instance) projected through the floor's UiMapAssignment regions. Where
// several floors' regions hold the spot, only FLOOR_OF_BOSS decides; spawns
// carry no WMO group, and nearest-boss or region-size rules matched the
// journal's floor only 55-60% of the time. Checked against the journal's
// own pins: unambiguous placements were within 0.03 of them (median).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { floorIdOf, normalizeMapName } from "../backend/src/Atlas/journalMapPipeline.js";

const TABLE_BUILD = "5.5.4.71317";
// Instances the add-on has no map for whose floors exist in the client:
// instance map ID -> UiMap IDs, in floor order.
const EXTRA_FLOORS = { 533: [162, 163, 164, 165, 166, 167] };
// Forever's own dungeons, which the client has no map of: Holdfast's own
// illustrated maps (3:2 pictures), by floor. `image` is relative to the
// --images folder the map build reads; the pictures are not in Git.
const DRAWN_CREDIT = "Map illustrated for Holdfast";
const DRAWN_FLOORS = {
  2959: [["Surface", "City of Dalaran/City-of-Dalaran-Floor-01-Surface.png"], ["The Underbelly", "City of Dalaran/City-of-Dalaran-Floor-02-The-Underbelly.png"]],
  2970: [["Main City", "The Drowned City/The-Drowned-City-Floor-01-Main-City.png"], ["Atal'Byzal", "The Drowned City/The-Drowned-City-Floor-02-Atal-Byzal.png"]],
  2974: [
    ["Blackmaw Grove", "Blackmaw Hold/Blackmaw-Hold-Floor-01-Blackmaw-Grove.png"], ["Festering Grotto", "Blackmaw Hold/Blackmaw-Hold-Floor-02-Festering-Grotto.png"],
    ["Depths of the Fallen Grove", "Blackmaw Hold/Blackmaw-Hold-Floor-03-Depths-of-the-Fallen-Grove.png"], ["Depths of the Burrow", "Blackmaw Hold/Blackmaw-Hold-Floor-04-Depths-of-the-Burrow.png"],
    ["Depths of the Elders", "Blackmaw Hold/Blackmaw-Hold-Floor-05-Depths-of-the-Elders.png"], ["Depths of Forbidden Magic", "Blackmaw Hold/Blackmaw-Hold-Floor-06-Depths-of-Forbidden-Magic.png"],
  ],
  2994: [["Main Unit", "Alcaz Prison/Alcaz-Prison-Floor-01-Main-Unit.png"], ["Maximum Security Unit", "Alcaz Prison/Alcaz-Prison-Floor-02-Maximum-Security-Unit.png"]],
  2998: [["Excavation Site: Wetlands", "Excavation Site - Wetlands/Excavation-Site-Wetlands.png"]],
  2999: [["Ruins of Lordaeron", "Ruins of Lordaeron/Ruins-of-Lordaeron.png"]],
  3001: [["Shaper's Terrace", "Shaper's Terrace/Shapers-Terrace.png"]],
  3039: [["Krol'dok Stronghold", "Krol'Dok Stronghold/Kroldok-Stronghold.png"]],
  3065: [["The Hall of Thanes", "Hall of Thanes/Hall-of-Thanes.png"]],
};
// Encounters with no creature of their own (or a differently numbered one):
// the creatures fought, whose spawns' median is the pin.
const MEMBERS = {
  "230:theseven": [9034, 9035, 9036, 9037, 9038, 9039, 9040],
  "289:rasfrostwhisperer": [10508],
  "531:silithidroyalty": [15511, 15543, 15544],
  "531:twinemperors": [15275, 15276],
  "531:cthun": [15727],
  "533:thefourhorsemen": [16062, 16063, 16064, 16065],
};
// Where a spot lies in several floors' regions, the floor a boss is fought on,
// when that is a fixed fact of the instance (Naxxramas's wings). Anything not
// listed stays without a pin rather than guess.
const WING = { construct: 1, arachnid: 2, military: 3, plague: 4 };
const FLOOR_OF_BOSS = {
  // Shadowfang Keep: the cells by the entrance, the kitchen off the dining
  // hall and the wolves' den.
  33: { rethilgore: 1, razorclawthebutcher: 2, fenrusthedevourer: 3, wolfmasternandos: 3 },
  533: {
    patchwerk: WING.construct, grobbulus: WING.construct, gluth: WING.construct, thaddius: WING.construct,
    anubrekhan: WING.arachnid, grandwidowfaerlina: WING.arachnid, maexxna: WING.arachnid,
    instructorrazuvious: WING.military, gothiktheharvester: WING.military, thefourhorsemen: WING.military,
    noththeplaguebringer: WING.plague, heiganttheunclean: WING.plague, heigantheunclean: WING.plague, loatheb: WING.plague,
  },
};

// How a dungeon's floors read on the website (docs/dungeon-maps-plan.md,
// "Layout"): a better floor name, the wing or part of the run a floor belongs
// to when the dungeon is not one straight line, and the order to show them in
// (the order a group meets them). Indexes stay the client's.
const LAYOUT = {
  229: {
    floors: { 1: { wing: "Lower Spire" }, 2: { wing: "Lower Spire" }, 3: { wing: "Lower Spire" }, 4: { wing: "Lower Spire" }, 5: { wing: "Lower Spire" }, 6: { wing: "Lower Spire" },
      7: { name: "Upper Blackrock Spire", wing: "Upper Spire" } },
  },
  329: { floors: { 1: { wing: "Live (Main Gate)" }, 2: { wing: "Undead (Service Entrance)" } } },
  429: { floors: { 1: { wing: "North" }, 2: { wing: "West" }, 3: { wing: "West" }, 4: { wing: "West" }, 5: { wing: "East" }, 6: { wing: "East" } }, order: [5, 6, 2, 3, 4, 1] },
  531: { order: [2, 1, 3] },
  2959: { floors: { 1: { wing: "Streets: any order, Citadel last" }, 2: { wing: "Start: the sewers" } }, order: [2, 1] },
  2974: {
    floors: { 1: { wing: "Outdoors: any order" }, 2: { wing: "Outdoors: any order" }, 3: { wing: "The Hold" }, 4: { wing: "The Hold" }, 5: { wing: "The Hold" }, 6: { wing: "The Hold" } },
  },
};
// Pins placed by hand on a floor's picture: [boss, floor, x, y]. Where the
// client has no region for a floor (Upper Blackrock Spire), or the picture is
// Holdfast's own and the guides name the area a boss is fought in. A hand pin
// takes the place of any other pin of that boss.
const HAND_PINS = {
  229: [["Pyroguard Emberseer", 7, 0.3033, 0.2664], ["Warchief Rend Blackhand", 7, 0.484, 0.25], ["The Beast", 7, 0.643, 0.421], ["General Drakkisath", 7, 0.35, 0.489]],
  2959: [["Atrexis the Grave Knight", 2, 0.6, 0.57], ["Mana Devourer", 1, 0.34, 0.79], ["Fel Ancient", 1, 0.53, 0.53], ["Unstable Sentinel", 1, 0.62, 0.42], ["Shade of the Archmage", 1, 0.5, 0.2]],
  2974: [["Bonesnout the Unbroken", 1, 0.77, 0.51], ["Withermaw", 2, 0.58, 0.43], ["Unbound Spirit", 3, 0.56, 0.29], ["Blackmaw Behemoth", 4, 0.56, 0.38],
    ["Elder Shaman Bloodmane", 5, 0.46, 0.72], ["Varrox Bleakhoof", 6, 0.6, 0.59]],
  2998: [["Saltspine", 1, 0.57, 0.4], ["Shadetooth", 1, 0.32, 0.4], ["Highland Horror", 1, 0.1, 0.32], ["Relic Guardian", 1, 0.35, 0.65]],
  2999: [["Rath'mael", 1, 0.4, 0.8]],
  3001: [["Venomridge", 1, 0.49, 0.43], ["Nanaya", 1, 0.73, 0.58]],
  3065: [["Faldrim Anvilmar", 1, 0.5, 0.64], ["Infurnus", 1, 0.7, 0.43], ["Durgen Dirgehammer", 1, 0.5, 0.15]],
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = path.join(root, "backend/src/Atlas/data/sources");
const OUT = path.join(SOURCES, "journal-maps-supplement.json");
const args = {};
process.argv.slice(2).forEach((value, index, all) => {
  if (value.startsWith("--")) args[value.slice(2)] = all[index + 1] && !all[index + 1].startsWith("--") ? all[index + 1] : true;
});
const need = (name) => { if (!args[name] || args[name] === true) throw new Error(`--${name} is required.`); return path.resolve(args[name]); };

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 1; } else if (c === '"') quoted = false; else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; } else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((key, i) => [key, r[i]])));
}

async function table(dir, name) {
  const file = path.join(dir, `${name}.csv`);
  if (!existsSync(file)) {
    const response = await fetch(`https://wago.tools/db2/${name}/csv?build=${TABLE_BUILD}`, { headers: { "User-Agent": "dungeon-map-pipeline/1.0" } });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    writeFileSync(file, await response.text());
  }
  return parseCsv(readFileSync(file, "utf8"));
}

const median = (values) => { const s = [...values].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function project(region, [x, y, z]) {
  const [minX, minY, minZ, maxX, maxY, maxZ] = [0, 1, 2, 3, 4, 5].map((i) => Number(region[`Region_${i}`]));
  if (x < minX || x > maxX || y < minY || y > maxY || z < minZ || z > maxZ) return null;
  const [u0, v0, u1, v1] = ["UiMin_0", "UiMin_1", "UiMax_0", "UiMax_1"].map((key) => Number(region[key]));
  const u = u0 + ((maxY - y) / (maxY - minY)) * (u1 - u0);
  const v = v0 + ((maxX - x) / (maxX - minX)) * (v1 - v0);
  return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { x: u, y: v } : null;
}

async function main() {
  const tablesDir = need("tables");
  mkdirSync(tablesDir, { recursive: true });
  const [artTiles, mapArt, assignments, groupMembers] = await Promise.all(["UiMapArtTile", "UiMapXMapArt", "UiMapAssignment", "UiMapGroupMember"].map((name) => table(tablesDir, name)));
  const artOfFile = new Map(artTiles.map((row) => [Number(row.FileDataID), Number(row.UiMapArtID)]));
  const uiMapsOfArt = new Map();
  for (const row of mapArt) uiMapsOfArt.set(Number(row.UiMapArtID), [...(uiMapsOfArt.get(Number(row.UiMapArtID)) || []), Number(row.UiMapID)]);
  const regionsOf = new Map();
  for (const row of assignments) regionsOf.set(Number(row.UiMapID), [...(regionsOf.get(Number(row.UiMapID)) || []), row]);
  const floorName = new Map(groupMembers.map((row) => [Number(row.UiMapID), row.Name_lang || null]));

  const tilesOfUiMap = (uiMap) => {
    const art = mapArt.find((row) => Number(row.UiMapID) === uiMap)?.UiMapArtID;
    return artTiles.filter((row) => row.UiMapArtID === art && row.LayerIndex === "0")
      .sort((a, b) => Number(a.RowIndex) - Number(b.RowIndex) || Number(a.ColIndex) - Number(b.ColIndex)).map((row) => Number(row.FileDataID));
  };
  const supplementFloors = Object.entries(EXTRA_FLOORS).map(([instanceId, uiMaps]) => ({
    instanceId: Number(instanceId),
    floors: uiMaps.map((uiMap, i) => ({ index: i + 1, floorId: floorIdOf(Number(instanceId), i + 1), name: floorName.get(uiMap) ?? null, wing: null, tiles: tilesOfUiMap(uiMap) })),
  })).concat(Object.entries(DRAWN_FLOORS).map(([instanceId, floors]) => ({
    instanceId: Number(instanceId),
    floors: floors.map(([name, image], i) => ({ index: i + 1, floorId: floorIdOf(Number(instanceId), i + 1), name, wing: null, tiles: [], image, credit: DRAWN_CREDIT })),
  })));

  const base = JSON.parse(readFileSync(path.join(SOURCES, "journal-maps.json"), "utf8"));
  const instances = [...base.instances, ...supplementFloors.filter((extra) => !base.instances.some((i) => i.instanceId === extra.instanceId)).map((extra) => ({ ...extra, pins: [] }))];
  const { dungeons } = JSON.parse(readFileSync(path.join(root, "backend/src/Atlas/data/atlas.json"), "utf8"));
  const creatures = JSON.parse(readFileSync(path.join(SOURCES, "azerothcore-creatures.json"), "utf8"));
  const spawns = new Map();
  for (const [npc, map, x, y, z] of creatures.tables.spawns) spawns.set(`${npc}:${map}`, [...(spawns.get(`${npc}:${map}`) || []), [x, y, z]]);

  const report = [];
  const out = [];
  for (const instance of instances) {
    const dungeon = dungeons.find((entry) => entry.instanceId === instance.instanceId);
    if (!dungeon) continue;
    const hand = (HAND_PINS[instance.instanceId] || []).map(([name, floor, x, y]) => ({ name, floor, x, y, source: "map" }));
    const pinned = new Set([...instance.pins, ...hand].map((pin) => normalizeMapName(pin.name)));
    const pins = [...hand];
    for (const boss of dungeon.bosses || []) {
      if (pinned.has(normalizeMapName(boss.name))) continue;
      const npcs = MEMBERS[`${instance.instanceId}:${normalizeMapName(boss.name)}`] || [boss.npcId];
      const points = npcs.flatMap((npc) => spawns.get(`${npc}:${instance.instanceId}`) || []);
      if (!points.length) { report.push([instance.instanceId, boss.name, "no spawn"]); continue; }
      const spot = [0, 1, 2].map((axis) => median(points.map((point) => point[axis])));
      const candidates = [];
      for (const floor of instance.floors) {
        if (!floor.tiles.length) continue;
        const uiMaps = uiMapsOfArt.get(artOfFile.get(floor.tiles[0])) || [];
        const hits = uiMaps.flatMap((uiMap) => (regionsOf.get(uiMap) || []).filter((row) => Number(row.MapID) === instance.instanceId).map((row) => project(row, spot)).filter(Boolean));
        if (hits.length) candidates.push({ floor, at: hits[0] });
      }
      const known = FLOOR_OF_BOSS[instance.instanceId]?.[normalizeMapName(boss.name)];
      const chosen = candidates.length === 1 ? candidates : candidates.filter((candidate) => candidate.floor.index === known);
      if (chosen.length !== 1) { report.push([instance.instanceId, boss.name, candidates.length ? `on ${candidates.length} floors, which one is not known` : "outside floors"]); continue; }
      const [{ floor, at }] = chosen;
      pins.push({ name: boss.name, floor: floor.index, x: Number(at.x.toFixed(4)), y: Number(at.y.toFixed(4)), source: "spawn" });
    }
    const extra = supplementFloors.find((entry) => entry.instanceId === instance.instanceId);
    const layout = LAYOUT[instance.instanceId];
    const floors = extra?.floors.map((floor) => ({ ...floor, ...(layout?.floors?.[floor.index] || {}) }));
    const overrides = !extra && layout?.floors ? Object.entries(layout.floors).map(([index, change]) => ({ index: Number(index), ...change })) : null;
    if (pins.length || extra || layout) {
      out.push({ instanceId: instance.instanceId, ...(floors ? { floors } : {}), ...(overrides ? { floorChanges: overrides } : {}), ...(layout?.order ? { order: layout.order } : {}),
        pins: pins.sort((a, b) => a.floor - b.floor || a.name.localeCompare(b.name)) });
    }
  }
  const supplement = {
    schemaVersion: 1,
    source: { tables: `wago.tools ${TABLE_BUILD} (UiMapAssignment, UiMapArtTile)`, spawns: `${creatures.source} ${creatures.revision}`, license: creatures.license },
    instances: out,
  };
  writeFileSync(OUT, `${JSON.stringify(supplement, null, 1)}\n`);
  for (const [id, hand] of Object.entries(HAND_PINS)) {
    const dungeon = dungeons.find((entry) => entry.instanceId === Number(id));
    for (const [name] of hand) if (!dungeon?.bosses.some((boss) => normalizeMapName(boss.name) === normalizeMapName(name))) throw new Error(`Hand pin ${name} is not a boss of ${id}.`);
  }
  console.log(`${out.reduce((n, i) => n + i.pins.length, 0)} pins, ${supplementFloors.reduce((n, i) => n + i.floors.length, 0)} extra floors; ${report.length} bosses left without a pin.`);
  if (args.report) for (const line of report) console.log(line.join(" | "));
}

await main();
