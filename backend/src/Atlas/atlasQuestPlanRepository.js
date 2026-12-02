// Serves the dungeon quest planner (Atlas/atlasQuestPlan.js) for the API:
// the dungeon from the atlas, its quests from the quest catalog, the
// character state from the caller (POST) or from what the add-on last
// synced (GET), and the dungeon's editorial quest data when there is any.
// Read-only and local.

import { loadAtlas, loadQuestCatalog } from "./atlasData.js";
import { MAX_GROUP_MEMBERS, buildGroupQuestPlan } from "./atlasGroupQuestPlan.js";
import { buildQuestPlan } from "./atlasQuestPlan.js";
import { readCharacterState } from "./atlasReadiness.js";
import { resolveDungeonId } from "./atlasRepository.js";
import { parentKeyFor, wingsOf } from "./atlasWings.js";
import { publishedEditorialQuestPlan } from "./editorialQuestPlan.js";

// The one place player plans read editorial quest data from: the Dungeon
// Content Studio's active published revision (Atlas/editorialQuestPlan.js),
// never a draft. Null when nothing is published. Its document follows
// docs/dungeon-quest-planner.md (schema 1); the planner checks it and
// reports problems, so a bad document never breaks a plan.
export function loadEditorialQuestPlan(instanceId) {
  return publishedEditorialQuestPlan(instanceId);
}

// A quest is the same quest in every dungeon that lists it, but a few
// dungeon entries lack the giver another entry names (Blackrock Depths and
// Blackrock Spire share the Windsor chain). Such an entry takes the first
// named giver in catalog order; the add-on's exporter does the same.
let giverCache = null;
function namedGivers() {
  if (!giverCache) {
    giverCache = new Map();
    for (const entry of loadQuestCatalog().catalog.dungeons) {
      for (const quest of entry.quests) {
        if (quest.relevance !== "zone" && quest.giver?.name && !giverCache.has(quest.questId)) giverCache.set(quest.questId, quest.giver);
      }
    }
  }
  return giverCache;
}
const withGiver = (quest) => (quest.giver?.name || !namedGivers().has(quest.questId) ? quest : { ...quest, giver: namedGivers().get(quest.questId) });

// What the planner needs of the dungeon (or wing) an id names, or null.
function planInput(id) {
  const target = resolveDungeonId(id);
  if (!target) return null;
  const dungeon = loadAtlas().byId.get(target.instanceId);
  const entry = loadQuestCatalog().byId.get(target.instanceId);
  if (!dungeon || !entry) return null;
  const wing = target.wingKey ? wingsOf(dungeon).find((candidate) => candidate.dungeonKey === target.wingKey) : null;
  return {
    target,
    dungeon: { instanceId: dungeon.instanceId, dungeonKey: wing?.dungeonKey || parentKeyFor(dungeon), name: wing?.name || dungeon.name,
      zoneName: dungeon.zoneName ?? null, entrance: dungeon.entrance ?? null },
    quests: entry.quests.map(withGiver),
    questList: entry.curated ? "curated" : "unknown",
  };
}

// editorial: undefined = the published revision; null = none (the catalog
// alone); a document = that document (the studio's draft preview).
function plan(input, { state, questLog, editorial, party }) {
  const result = buildQuestPlan({ dungeon: input.dungeon, quests: input.quests, state, questLog, wingKey: input.target.wingKey, party,
    editorial: editorial === undefined ? loadEditorialQuestPlan(input.target.instanceId) : editorial });
  return { ...result, questList: input.questList };
}

// A plan from the quest state the caller sends (docs/dungeon-quest-readiness.md).
// The state may carry the quest log's entries ({ questId, isComplete }) as
// the add-on reports them. { status: "ok", result } | { status: "invalid", problems } | null.
//   editorial: leave it out for the published revision (what players get);
//   only the studio's draft preview passes a document, or null for none.
export function atlasQuestPlanFromState(id, { state: rawState, editorial = undefined, party = null } = {}) {
  const input = planInput(id);
  if (!input) return null;
  const entries = Array.isArray(rawState?.questLog?.entries) ? rawState.questLog.entries : null;
  const normalized = entries && !Array.isArray(rawState.questLog.questIds)
    ? { ...rawState, questLog: { ...rawState.questLog, questIds: entries.map((entry) => entry?.questId) } } : rawState;
  const { state, problems } = readCharacterState(normalized);
  if (!state) return { status: "invalid", problems };
  if (editorial !== undefined && editorial !== null && (typeof editorial !== "object" || Array.isArray(editorial))) return { status: "invalid", problems: ["editorial must be an object or null"] };
  if (party !== null && (typeof party !== "object" || Array.isArray(party))) return { status: "invalid", problems: ["party must be an object or null"] };
  return { status: "ok", result: plan(input, { state, questLog: entries ? { entries } : null, editorial, party }) };
}

// A character's plan from the quest state the add-on last synced (`stored`
// is readCharacterQuestStateInDatabase's result, or null when nothing was
// synced: then every quest that depends on the character is unknown).
export function atlasCharacterQuestPlan(id, stored) {
  const input = planInput(id);
  if (!input) return null;
  const result = plan(input, { state: stored?.state || null, questLog: stored?.questLog || null, editorial: undefined, party: null });
  return {
    ...result,
    character: stored ? { capturedAt: stored.capturedAt, receivedAt: stored.receivedAt,
      completedCoverage: stored.state.completed.coverage, questLogCoverage: stored.state.questLog.coverage } : null,
  };
}

// A member added by hand: only who it is (faction, race, class, level), no
// quest state, so every quest that depends on its quests is "unknown".
const ENTERED_FIELDS = ["faction", "race", "classToken", "level"];
function enteredState(raw) {
  const facts = Object.fromEntries(ENTERED_FIELDS.map((name) => [name, raw?.[name] ?? null]));
  return readCharacterState({ schemaVersion: 1, ...facts, completed: { coverage: "none" }, questLog: { coverage: "none" } });
}

// The group plan (Atlas/atlasGroupQuestPlan.js) for a dungeon or wing.
//   synced:  [{ key, name, stored }] the caller's own characters, `stored` as
//            readCharacterQuestStateInDatabase returns it (null: nothing synced)
//   entered: [{ name, faction, race, classToken, level }] members added by hand
// { status: "ok", result } | { status: "invalid", problems } | null (no such dungeon).
export function atlasGroupQuestPlan(id, { synced = [], entered = [] } = {}) {
  const input = planInput(id);
  if (!input) return null;
  if (!Array.isArray(entered)) return { status: "invalid", problems: ["members must be a list"] };
  if (synced.length + entered.length > MAX_GROUP_MEMBERS) return { status: "invalid", problems: [`at most ${MAX_GROUP_MEMBERS} members`] };
  const problems = [];
  const members = synced.map((member) => ({ key: member.key, name: member.name, source: "synced", state: member.stored?.state || null,
    questLog: member.stored?.questLog || null, capturedAt: member.stored?.capturedAt ?? null }));
  entered.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`members[${index}] must be an object`); return; }
    const { state, problems: wrong } = enteredState(raw);
    if (!state) { problems.push(...wrong.map((problem) => `members[${index}]: ${problem}`)); return; }
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 40) : `Member ${index + 1}`;
    members.push({ key: `entered:${index}`, name, source: "entered", state, questLog: null, capturedAt: null });
  });
  if (problems.length) return { status: "invalid", problems };
  const result = buildGroupQuestPlan({ dungeon: input.dungeon, quests: input.quests, members, wingKey: input.target.wingKey,
    editorial: loadEditorialQuestPlan(input.target.instanceId) });
  return { status: "ok", result: { ...result, questList: input.questList } };
}
