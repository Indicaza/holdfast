// Group quest preparation: for one dungeon (or wing) and the characters
// going in together, where each dungeon quest stands for each of them, who
// already holds it, who could share it with whom, who still has to fetch it
// from the giver, and where it is turned in. Pure and deterministic, built
// on the same rules as one character's plan (atlasReadiness.questState over
// the catalog with the published editorial data laid over it), so a member's
// column always agrees with that member's own checklist.
//
// Nothing is guessed:
//   - a member whose quest state was not synced (or who was added by hand
//     with only faction, race, class and level) is "unknown" wherever the
//     state matters;
//   - sharing is offered only for quests whose shareability is known "yes",
//     only from a member who holds the quest in the quest log, and only to a
//     member for whom the quest is known "available" (eligible, not done,
//     not in the log, prerequisites met), which is what the game asks of a
//     shared quest;
//   - a giver, turn-in or location the data does not have is null, and the
//     page says "not in our data";
//   - "objectives in the dungeon" is true only when the catalog has
//     AzerothCore evidence for it (a creature, object or drop inside this
//     instance), else null (not known), never false.
//
// Contract (schema 1):
//   members: [{ key, name, source: "synced" | "entered", state: readCharacterState | null,
//               questLog: { entries: [{ questId, isComplete }] } | null, capturedAt | null }]
//   result:  { schemaVersion, dungeon, editorial, members: [...], quests: [...], counts, problems }

import { evaluateReadiness, emptyCharacterState, questState } from "./atlasReadiness.js";
import { questsWithEditorial, validLocation } from "./atlasQuestPlan.js";

export const GROUP_QUEST_PLAN_SCHEMA = 1;
export const MAX_GROUP_MEMBERS = 10;
// What the group does about one quest, in the order the page lists them.
export const GROUP_ACTIONS = Object.freeze(["share", "pickup", "blocked", "unknown", "ready", "none"]);
const SHOWN_RELEVANCE = new Set(["dungeon", "optional"]);

const isId = (value) => Number.isSafeInteger(value) && value > 0;

// A giver or turn-in: its name and location when the data has them (null
// otherwise), and whether the Guildweaver editors supplied and checked it.
function person(raw, { editorial, verified }) {
  if (!raw || (!raw.name && !raw.location)) return null;
  return { name: raw.name ?? null, location: validLocation(raw.location), editorial: editorial === true, verified: editorial === true && verified === true };
}

// Objectives (or the giver) inside this instance, from AzerothCore evidence.
function inside(quest) {
  const evidence = Array.isArray(quest.evidence) ? quest.evidence : [];
  return {
    objectivesInside: evidence.some((entry) => entry && entry.kind !== "giver") ? true : null,
    giverInside: evidence.some((entry) => entry && entry.kind === "giver") ? true : null,
  };
}

export function buildGroupQuestPlan({ dungeon, quests, members = [], editorial = null, wingKey = null } = {}) {
  const instanceId = dungeon?.instanceId ?? null;
  const { quests: merged, editorial: doc, problems } = questsWithEditorial(quests, editorial, instanceId);
  const applicable = merged.filter((quest) => quest.relevance !== "zone" && (!wingKey || !quest.wing || quest.wing === wingKey));
  const byId = new Map(applicable.map((quest) => [quest.questId, quest]));

  const roster = members.slice(0, MAX_GROUP_MEMBERS).map((member) => {
    const state = member.state || emptyCharacterState();
    const logEntries = new Map((member.questLog?.entries || []).filter((entry) => entry && isId(entry.questId)).map((entry) => [entry.questId, entry]));
    const readiness = evaluateReadiness(merged, state, { wingKey });
    return {
      key: String(member.key), name: member.name || "Unnamed", source: member.source === "entered" ? "entered" : "synced",
      reported: Boolean(member.state), state, logEntries, capturedAt: member.capturedAt ?? null,
      summary: {
        key: String(member.key), name: member.name || "Unnamed", source: member.source === "entered" ? "entered" : "synced",
        capturedAt: member.capturedAt ?? null, synced: Boolean(member.state) && member.source !== "entered",
        faction: state.faction, race: state.race, classToken: state.classToken, level: state.level,
        completedCoverage: state.completed.coverage, questLogCoverage: state.questLog.coverage,
        readiness: { readiness: readiness.readiness, required: readiness.required, counts: readiness.counts },
      },
    };
  });

  const nameOf = (questId) => byId.get(questId)?.name ?? null;
  const shown = [...byId.values()].filter((quest) => SHOWN_RELEVANCE.has(quest.relevance));
  const rows = shown.map((quest) => {
    const cells = roster.map((member) => {
      const { state, reasons } = questState(quest, member.state);
      const entry = member.logEntries.get(quest.questId);
      const objectivesComplete = state === "accepted" && typeof entry?.isComplete === "boolean" ? entry.isComplete : null;
      const blockedBy = state === "prerequisites" ? reasons.filter((reason) => reason.startsWith("prerequisite:"))
        .map((reason) => Number(reason.slice("prerequisite:".length))).map((questId) => ({ questId, name: nameOf(questId) })) : [];
      return { key: member.key, state, reasons, objectivesComplete, ...(blockedBy.length ? { blockedBy } : {}) };
    });
    const keysIn = (name) => cells.filter((cell) => cell.state === name).map((cell) => cell.key);
    const holders = keysIn("accepted");
    const available = keysIn("available");
    const shareable = quest.shareable === "yes" ? "yes" : quest.shareable === "no" ? "no" : "unknown";
    const sharers = shareable === "yes" ? holders : [];
    const receive = sharers.length ? available : [];
    const pickup = sharers.length ? [] : available;
    const blocked = keysIn("prerequisites");
    const unknown = keysIn("unknown");
    let action;
    if (receive.length) action = "share";
    else if (pickup.length) action = "pickup";
    else if (blocked.length) action = "blocked";
    else if (unknown.length) action = "unknown";
    else if (holders.length) action = "ready";
    else action = "none";
    const verified = quest.editorial?.verified === true;
    const giver = person(quest.giver, { editorial: quest.giver?.editorial === true, verified });
    return {
      questId: quest.questId, name: quest.name, relevance: quest.relevance, level: quest.level ?? null, minLevel: quest.minLevel ?? null,
      shareable, ...inside(quest),
      giver: giver ? { ...giver, kind: quest.giver?.kind ?? null } : null,
      startsFromItem: quest.startsFromItem ?? null,
      // Only the editors' data names a turn-in: none is null ("not in our data").
      turnIn: person(quest.turnIn, { editorial: true, verified }),
      source: quest.editorial ? "editorial" : "catalog",
      members: cells,
      holders, sharers, receive, pickup, blocked, unknown,
      done: keysIn("completed"), ineligible: keysIn("ineligible"),
      action,
    };
  });
  // Every member ineligible: the quest is not for this group.
  const forGroup = rows.filter((row) => row.ineligible.length < roster.length || !roster.length);
  const rank = (row) => (row.relevance === "dungeon" ? 0 : 1) * 10 + GROUP_ACTIONS.indexOf(row.action);
  forGroup.sort((a, b) => rank(a) - rank(b) || a.questId - b.questId);
  const counts = Object.fromEntries(GROUP_ACTIONS.map((action) => [action, forGroup.filter((row) => row.relevance === "dungeon" && row.action === action).length]));

  return {
    schemaVersion: GROUP_QUEST_PLAN_SCHEMA,
    dungeon: { instanceId, dungeonKey: dungeon?.dungeonKey ?? null, name: dungeon?.name ?? null, wingKey: wingKey ?? null, zoneName: dungeon?.zoneName ?? null },
    editorial: doc ? { used: true, revision: doc.revision } : { used: false, revision: null },
    members: roster.map((member) => member.summary),
    quests: forGroup,
    hidden: { notForGroup: rows.length - forGroup.length },
    counts,
    problems,
  };
}
