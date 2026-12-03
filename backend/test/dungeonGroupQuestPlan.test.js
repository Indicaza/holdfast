import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { loadAtlas, loadQuestCatalog } from "../src/Atlas/atlasData.js";
import { GROUP_ACTIONS, MAX_GROUP_MEMBERS, buildGroupQuestPlan } from "../src/Atlas/atlasGroupQuestPlan.js";
import { buildQuestPlan } from "../src/Atlas/atlasQuestPlan.js";
import { readCharacterState } from "../src/Atlas/atlasReadiness.js";
import { withHttpApp } from "../testSupport/httpHarness.js";
import { BUILD, connect, post, syncCharacter } from "../testSupport/lootHarness.js";

// The group quest plan (docs/dungeon-quest-planner.md, "Group plan").
// Real catalog data: The Deadmines (36): required 166, 167, 168, 214, 2040
// (alliance); 166 and 214 need 155, the end of the Defias chain; 166 is
// shareable in the catalog.

const editorialFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/editorial-quest-plan.deadmines.json", import.meta.url), "utf8"));
const DEFIAS_CHAIN = [65, 132, 135, 141, 142, 155];

function stateOf(overrides = {}) {
  const { state, problems } = readCharacterState({ schemaVersion: 1, faction: "alliance", race: "Human", classToken: "WARRIOR", level: 20,
    completed: { coverage: "full", questIds: [] }, questLog: { coverage: "full", questIds: [] }, ...overrides });
  assert.deepEqual(problems, []);
  return state;
}

const deadmines = () => {
  const dungeon = loadAtlas().byId.get(36);
  return { instanceId: 36, dungeonKey: "36", name: dungeon.name, zoneName: dungeon.zoneName, entrance: dungeon.entrance };
};
const groupFor = (members, options = {}) => buildGroupQuestPlan({ dungeon: deadmines(), quests: loadQuestCatalog().byId.get(36).quests, members, ...options });
const row = (plan, questId) => plan.quests.find((entry) => entry.questId === questId);
const cell = (plan, questId, key) => row(plan, questId).members.find((entry) => entry.key === key);

test("who holds, who can share to whom, who must fetch it", () => {
  const plan = groupFor([
    { key: "rook", name: "Rook", state: stateOf({ completed: { coverage: "full", questIds: DEFIAS_CHAIN }, questLog: { coverage: "full", questIds: [166] } }),
      questLog: { entries: [{ questId: 166, isComplete: false }] } },
    { key: "fern", name: "Fern", state: stateOf({ completed: { coverage: "full", questIds: DEFIAS_CHAIN } }) },
    { key: "moss", name: "Moss", state: stateOf() },
  ]);
  assert.equal(plan.schemaVersion, 1);
  assert.deepEqual(plan.members.map((member) => member.key), ["rook", "fern", "moss"]);
  const defias = row(plan, 166);
  assert.equal(defias.shareable, "yes");
  assert.deepEqual(defias.holders, ["rook"]);
  assert.deepEqual(defias.sharers, ["rook"]);
  assert.deepEqual(defias.receive, ["fern"], "Fern meets the chain: Rook can share it");
  assert.deepEqual(defias.pickup, [], "someone can share, so nobody has to travel");
  assert.deepEqual(defias.blocked, ["moss"], "Moss has not done the chain: a shared quest would be refused");
  assert.deepEqual(cell(plan, 166, "moss").blockedBy, [{ questId: 155, name: "The Defias Brotherhood" }]);
  assert.equal(cell(plan, 166, "rook").objectivesComplete, false);
  assert.equal(defias.action, "share");
  assert.equal(defias.objectivesInside, true, "VanCleef's head drops inside");
  assert.equal(defias.giver.name, "Gryan Stoutmantle");
  assert.equal(defias.giver.location.mapId, 1436);
  assert.equal(defias.giver.editorial, false);
  assert.equal(defias.turnIn, null, "the catalog has no turn-in: not guessed from the giver");
  // A member's column agrees with that member's own plan.
  for (const [key, state] of [["fern", stateOf({ completed: { coverage: "full", questIds: DEFIAS_CHAIN } })], ["moss", stateOf()]]) {
    const own = buildQuestPlan({ dungeon: deadmines(), quests: loadQuestCatalog().byId.get(36).quests, state });
    assert.deepEqual(plan.members.find((member) => member.key === key).readiness, own.readiness);
  }
  assert.ok(plan.quests.every((entry) => GROUP_ACTIONS.includes(entry.action)));
  assert.ok(plan.quests.every((entry) => entry.relevance === "dungeon" || entry.relevance === "optional"));
  const ranks = plan.quests.map((entry) => (entry.relevance === "dungeon" ? 0 : 10) + GROUP_ACTIONS.indexOf(entry.action));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), "dungeon quests first, the most urgent action first");
});

test("nothing is shared from or to a member whose state is not known", () => {
  const plan = groupFor([
    { key: "rook", name: "Rook", state: stateOf({ completed: { coverage: "full", questIds: DEFIAS_CHAIN }, questLog: { coverage: "full", questIds: [166] } }) },
    { key: "ghost", name: "Ghost", state: null },
    { key: "guest", name: "Guest", source: "entered", state: readCharacterState({ schemaVersion: 1, faction: "alliance", race: "Dwarf", classToken: "PALADIN", level: 22,
      completed: { coverage: "none" }, questLog: { coverage: "none" } }).state },
  ]);
  const defias = row(plan, 166);
  assert.deepEqual(defias.receive, []);
  assert.deepEqual(defias.unknown, ["ghost", "guest"]);
  assert.equal(defias.action, "unknown");
  const guest = plan.members.find((member) => member.key === "guest");
  assert.equal(guest.synced, false);
  assert.equal(guest.source, "entered");
  assert.equal(guest.completedCoverage, "none");
  assert.equal(plan.members.find((member) => member.key === "ghost").synced, false);
});

test("a quest nobody in the group can take is left out and counted", () => {
  const horde = (key) => ({ key, name: key, state: stateOf({ faction: "horde", race: "Orc", classToken: "SHAMAN" }) });
  const plan = groupFor([horde("a"), horde("b")]);
  assert.equal(row(plan, 166), undefined, "an Alliance quest is not for a Horde group");
  assert.ok(plan.hidden.notForGroup > 0);
  const mixed = groupFor([horde("a"), { key: "c", name: "c", state: stateOf() }]);
  assert.deepEqual(row(mixed, 166).ineligible, ["a"]);
});

test("shareability no or unknown: everyone who can take it fetches it", () => {
  const quests = [
    { questId: 900001, name: "SYNTHETIC unshareable", relevance: "dungeon", faction: "both", shareable: "no", prerequisites: [], prerequisitesKnown: true },
    { questId: 900002, name: "SYNTHETIC shareability unknown", relevance: "dungeon", faction: "both", shareable: "unknown", prerequisites: [], prerequisitesKnown: true },
  ];
  const plan = buildGroupQuestPlan({ dungeon: { instanceId: 1 }, quests, members: [
    { key: "a", name: "a", state: stateOf({ questLog: { coverage: "full", questIds: [900001, 900002] } }) },
    { key: "b", name: "b", state: stateOf() },
  ] });
  for (const questId of [900001, 900002]) {
    assert.deepEqual(row(plan, questId).sharers, []);
    assert.deepEqual(row(plan, questId).pickup, ["b"]);
    assert.equal(row(plan, questId).action, "pickup");
    assert.equal(row(plan, questId).objectivesInside, null, "no evidence: not known, never false");
    assert.equal(row(plan, questId).giver, null);
  }
});

test("editorial turn-in and shareability reach the group plan", () => {
  // The fixture (SYNTHETIC edits): 166 turned in to Gryan Stoutmantle, not shareable; 214 shareable.
  const plan = groupFor([{ key: "a", name: "a", state: stateOf({ completed: { coverage: "full", questIds: DEFIAS_CHAIN } }) }], { editorial: editorialFixture });
  assert.equal(plan.editorial.used, true);
  const defias = row(plan, 166);
  assert.equal(defias.source, "editorial");
  assert.equal(defias.shareable, "no");
  assert.deepEqual(defias.turnIn, { name: "Gryan Stoutmantle", location: { mapId: 1436, x: 0.5633, y: 0.4752, zoneName: "Westfall" }, editorial: true, verified: false });
  assert.equal(row(plan, 214).shareable, "yes");
});

test("POST /group-plan: own characters only, members by hand, nothing stored", () => withHttpApp(async ({ request }) => {
  const ash = await connect(request, { id: "discord-group-ash", username: "ash" });
  const bram = await connect(request, { id: "discord-group-bram", username: "bram" });
  const rook = await syncCharacter(request, ash.token, "character-group-rook", "Rook");
  const fern = await syncCharacter(request, ash.token, "character-group-fern", "Fern");
  const thorn = await syncCharacter(request, bram.token, "character-group-thorn", "Thorn");
  const envelope = { schemaVersion: 1, eventType: "quest_state", capturedAt: 1791800000, gameBuild: BUILD, realm: "Live Realm", region: "US",
    installationId: "install-fixture", characterId: "character-group-rook", payloadSchemaVersion: 1,
    payload: { schemaVersion: 1, capturedAt: 1791800000, faction: "alliance", race: "NightElf", classToken: "WARRIOR", level: 20,
      completed: { coverage: "full", questIds: DEFIAS_CHAIN }, questLog: { coverage: "full", entries: [{ questId: 166, isComplete: true }] } } };
  assert.equal((await post(request, ash.token, { streamKey: "quest_state:character-group-rook", kind: "state", revision: 1, envelope })).status, 201);

  const send = (cookie, body, dungeon = 36) => request(`/api/player/loot/dungeons/${dungeon}/group-plan`, { method: "POST", rawCookie: cookie, body });
  const ok = await send(ash.cookie, { characters: [rook, fern], members: [{ name: "Pug", faction: "alliance", race: "Human", classToken: "PRIEST", level: 21 }] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.members.map((member) => [member.name, member.source, member.synced]), [["Rook", "synced", true], ["Fern", "synced", false], ["Pug", "entered", false]]);
  const defias = ok.json.quests.find((entry) => entry.questId === 166);
  assert.deepEqual(defias.holders, [rook]);
  assert.equal(defias.members.find((entry) => entry.key === rook).objectivesComplete, true);
  assert.equal(ok.json.questList, "curated");

  // Another account's character answers like a missing one; its state is never read.
  assert.equal((await send(ash.cookie, { characters: [thorn] })).status, 404);
  assert.equal((await send(bram.cookie, { characters: [rook] })).status, 404);
  assert.equal((await send(ash.cookie, { characters: [rook] }, 999999)).status, 404);
  // Bad input.
  assert.equal((await send(ash.cookie, { members: [{ faction: "neutral" }] })).status, 400);
  assert.equal((await send(ash.cookie, { members: "x" })).status, 400);
  const many = Array.from({ length: MAX_GROUP_MEMBERS + 1 }, () => ({ name: "x" }));
  assert.equal((await send(ash.cookie, { members: many })).status, 400);
  // Signed out.
  assert.equal((await request("/api/player/loot/dungeons/36/group-plan", { method: "POST", body: {} })).status, 401);
}));
