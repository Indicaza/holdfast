// The group quest plan (POST /api/player/loot/dungeons/:id/group-plan,
// docs/dungeon-quest-planner.md "Group plan"), checked and shaped for the
// page. Every state and location comes from the server; nothing is inferred
// here.

import { planWaypoint } from './questPlanModel.js'

const list = (value) => (Array.isArray(value) ? value : [])
const isId = (value) => Number.isSafeInteger(value) && value > 0

// What one member's cell says about one quest.
export const MEMBER_STATE_COPY = Object.freeze({
  accepted: { label: 'Has it', tone: 'info' },
  completed: { label: 'Done', tone: 'ok' },
  available: { label: 'Can take', tone: 'warn' },
  prerequisites: { label: 'Needs chain', tone: 'quiet' },
  ineligible: { label: 'Not for them', tone: 'quiet' },
  unknown: { label: 'Not known', tone: 'quiet' },
})

export const GROUP_ACTION_COPY = Object.freeze({
  share: 'Share in the group',
  pickup: 'Pick up from the giver',
  blocked: 'Needs an earlier quest',
  unknown: 'Not known',
  ready: 'Everyone who can has it',
  none: 'Nothing to do',
})

// Client race tokens and their factions (what the add-on reports).
export const RACES = Object.freeze([
  ['Human', 'Human', 'alliance'], ['Dwarf', 'Dwarf', 'alliance'], ['NightElf', 'Night Elf', 'alliance'], ['Gnome', 'Gnome', 'alliance'],
  ['Orc', 'Orc', 'horde'], ['Scourge', 'Undead', 'horde'], ['Tauren', 'Tauren', 'horde'], ['Troll', 'Troll', 'horde'],
])
export const CLASSES = Object.freeze([
  ['WARRIOR', 'Warrior'], ['PALADIN', 'Paladin'], ['HUNTER', 'Hunter'], ['ROGUE', 'Rogue'], ['PRIEST', 'Priest'],
  ['SHAMAN', 'Shaman'], ['MAGE', 'Mage'], ['WARLOCK', 'Warlock'], ['DRUID', 'Druid'],
])

// A member added by hand, as the API takes it: unknown facts stay null.
export function enteredMember({ name = '', race = '', classToken = '', level = '' } = {}) {
  const known = RACES.find(([token]) => token === race)
  const number = Number(level)
  return {
    name: String(name).trim().slice(0, 40),
    race: known ? known[0] : null,
    faction: known ? known[2] : null,
    classToken: CLASSES.some(([token]) => token === classToken) ? classToken : null,
    level: Number.isSafeInteger(number) && number >= 1 && number <= 100 ? number : null,
  }
}

function person(raw, targetType) {
  if (!raw || typeof raw !== 'object') return null
  const name = typeof raw.name === 'string' && raw.name ? raw.name : ''
  const waypoint = raw.location ? planWaypoint({ ...raw.location, target: name, targetType, source: raw.editorial ? 'editorial' : 'catalog', verified: raw.verified }) : null
  return name || waypoint ? { name, waypoint } : null
}

export function groupQuestPlanModel(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.quests)) return null
  const members = list(data.members).map((member) => ({
    key: String(member?.key ?? ''), name: String(member?.name || 'Unnamed'), source: member?.source === 'entered' ? 'entered' : 'synced',
    synced: member?.synced === true, capturedAt: member?.capturedAt || null, level: member?.level ?? null,
    readiness: member?.readiness?.readiness || 'unknown',
  }))
  const names = new Map(members.map((member) => [member.key, member.name]))
  const nameList = (keys) => list(keys).map((key) => names.get(String(key))).filter(Boolean)
  const quests = data.quests.filter((row) => row && isId(row.questId)).map((row) => ({
    questId: row.questId,
    name: String(row.name || `Quest ${row.questId}`),
    relevance: row.relevance === 'optional' ? 'optional' : 'dungeon',
    shareable: ['yes', 'no'].includes(row.shareable) ? row.shareable : 'unknown',
    objectivesInside: row.objectivesInside === true,
    giver: person(row.giver, 'quest-giver'),
    startsFromItem: isId(row.startsFromItem) ? row.startsFromItem : null,
    turnIn: person(row.turnIn, 'turn-in'),
    action: GROUP_ACTION_COPY[row.action] ? row.action : 'unknown',
    cells: members.map((member) => {
      const cell = list(row.members).find((entry) => String(entry?.key) === member.key)
      const state = MEMBER_STATE_COPY[cell?.state] ? cell.state : 'unknown'
      return { key: member.key, state, objectivesComplete: cell?.objectivesComplete ?? null,
        blockedBy: list(cell?.blockedBy).map((entry) => entry?.name || (isId(entry?.questId) ? `quest ${entry.questId}` : '')).filter(Boolean) }
    }),
    sharers: nameList(row.sharers),
    receive: nameList(row.receive),
    pickup: nameList(row.pickup),
    blocked: nameList(row.blocked),
    unknown: nameList(row.unknown),
    holders: nameList(row.holders),
  }))
  return {
    members,
    quests,
    dungeonQuests: quests.filter((quest) => quest.relevance === 'dungeon'),
    optionalQuests: quests.filter((quest) => quest.relevance === 'optional'),
    hiddenNotForGroup: Number(data.hidden?.notForGroup) || 0,
    questList: data.questList === 'unknown' ? 'unknown' : 'curated',
  }
}

// "Rook and Fern", "Rook, Fern and Moss".
export function namesText(names) {
  if (names.length < 2) return names[0] || ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}
