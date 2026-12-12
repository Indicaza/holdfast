import { ingestTelemetry } from "../src/Character/Telemetry/ingestTelemetry.js";

// A level 60 Warrior as the addon syncs it: the character, equipment and
// talents streams. Talents use the legacy shape `collectLegacyTalents`
// writes (Systems/Character.lua): one tree per talent tab (id = tab index,
// 1-based), nodes positioned by GetTalentInfo's tier (y) and column (x),
// both 1-based. The build and gear are the Bridge's Arms golden request
// (guildweaver-bridge test/fixtures/sim/request.arms.json), so the request
// holdfast builds from this character must match that fixture.

export const ARMS_TALENTS = [
  [[0, 0, 3, 12282], [0, 2, 3, 12286], [1, 1, 3, 12295], [1, 3, 2, 12290], [2, 1, 1, 12296], [2, 2, 3, 12834], [3, 0, 1, 1310222],
    [3, 1, 3, 12163], [3, 2, 2, 16493], [4, 0, 2, 1289682], [4, 1, 1, 12292], [4, 2, 5, 1290261], [5, 0, 2, 12862], [6, 1, 1, 12294]],
  [[0, 1, 5, 12321], [0, 2, 5, 12320], [1, 2, 5, 12322], [3, 3, 2, 20502]],
  [[0, 0, 2, 12301]],
];

export const ARMS_GEAR = [
  [1, 12640, 2543], [2, 15411, 856], [3, 22241, 0], [15, 272414, 7667], [5, 252484, 1891], [9, 13400, 1885], [10, 15063, 8207],
  [6, 272403, 0], [7, 15062, 2543], [8, 226857, 1887], [11, 272408, 0], [12, 19325, 0], [13, 22321, 0], [14, 13965, 0],
  [16, 647, 1900], [18, 19107, 0],
];

// Legacy talent trees, with an unspent talent in each tab so the builder
// has rank-0 nodes to skip.
export function legacyTalentTrees(talents = ARMS_TALENTS) {
  return talents.map((ranks, tab) => ({
    id: tab + 1,
    name: ["Arms", "Fury", "Protection"][tab],
    nodes: [...ranks, [8, 3, 0, 0]].map(([row, col, rank, spellId], index) => ({
      id: index + 1,
      position: { x: col + 1, y: row + 1 },
      currentRank: rank,
      activeRank: rank,
      maxRanks: 5,
      entries: [{ id: index + 1, spellId: spellId || null, name: `Talent ${tab}-${row}-${col}`, selected: rank > 0, rank, maxRanks: 5 }],
    })),
    edges: [],
  }));
}

let revision = 0;

function envelope(eventType, characterId, capturedAt, payload) {
  return {
    schemaVersion: 1, eventType, capturedAt, characterId, installationId: "install-sim", realm: "Live Realm", region: "US",
    gameBuild: { version: "1.60.1", build: "71139", interface: 16001 }, payloadSchemaVersion: 1, payload: { schemaVersion: 1, ...payload },
  };
}

// Syncs the character through ingestTelemetry (as POST /api/bridge/telemetry
// does) and returns the canonical character id.
export function syncSimCharacter({
  deviceId, memberId, characterId = "character-sim-warrior", name = "Brann", level = 60, classInfo = { id: 1, name: "Warrior", token: "WARRIOR" },
  race = { id: 1, name: "Human", token: "Human" }, gear = ARMS_GEAR, talents = ARMS_TALENTS, specialization = null, capturedAt = 1791900000,
}) {
  let canonical = null;
  const streams = [
    ["character", { name, realm: "Live Realm", region: "US", level, class: classInfo, race, ...(specialization ? { specialization } : {}) }],
    ["equipment", { equipment: gear.map(([slotId, itemId, enchantId]) => ({ slot: `slot${slotId}`, slotId, itemId, enchantId: enchantId || null, itemLevel: 60 })) }],
    ["talents", { talents: { api: "legacy", pointsSpent: talents.flat().reduce((sum, entry) => sum + entry[2], 0), pointsAvailable: 0, trees: legacyTalentTrees(talents) } }],
  ];
  for (const [eventType, payload] of streams) {
    revision += 1;
    const result = ingestTelemetry({
      deviceId, memberId, idempotencyKey: `gw-sim-${eventType}-${characterId}-${revision}`,
      body: { streamKey: `${eventType}:${characterId}`, kind: "state", revision: capturedAt + revision, envelope: envelope(eventType, characterId, capturedAt, payload) },
      receivedAt: new Date(capturedAt * 1000 + revision).toISOString(),
    });
    if (!["created", "duplicate", "updated"].includes(result.status)) throw new Error(`${eventType}: ${result.status} ${result.error || ""}`);
    canonical = result.canonicalCharacterId || canonical;
  }
  return canonical;
}
