import { createContext, useCallback, useContext, useMemo, useState } from 'react'

import { onServerKey } from './playerModel.js'

// The character the whole dashboard works for: chosen once in the sidebar,
// read by every character-dependent page (wishlists, gear plans, dungeons).
//
// Provided by the app shell (PlayerDashboard). Pages never keep their own
// character selector; they call select(id) when they need to switch.
//
// {
//   character:       the active character on the chosen server, or null
//   characters:      the signed-in player's characters on that server
//   mainCharacterId: the player's designated main ('' when none)
//   select(id):      make another character active (remembered)
//   setMain(id):     designate a main ('' clears it)
// }
//
// A ?character= URL param still wins for deep links; pages resolve it with
// resolveActive(characters, requested, context).
const NONE = Object.freeze({
  character: null,
  characters: Object.freeze([]),
  mainCharacterId: '',
  select() {},
  setMain() {},
})

export const ActiveCharacterContext = createContext(NONE)

export function useActiveCharacter() {
  return useContext(ActiveCharacterContext) || NONE
}

// The character a page should use: the URL's when it names one of the
// player's characters, else the shell's active character, else the first.
export function resolveActive(characters = [], requested = '', active = null) {
  return characters.find((entry) => entry.id === requested)
    || characters.find((entry) => entry.id === active?.id)
    || characters[0]
    || null
}

// --- Remembered choices ----------------------------------------------------
// Per account and browser, like the server (playerModel's storeServer): the
// main once per account, the active character once per server ("all" for
// all servers), so switching servers brings back who was played there.

const MAIN_PREFIX = 'guildweaver:main:'
const SELECTED_PREFIX = 'guildweaver:character:'
// A main the player cleared on purpose, so the synced default (the first
// character Guildweaver saw) does not come back.
const NO_MAIN = 'none'

const mainKey = (userId) => `${MAIN_PREFIX}${userId}`
const selectedKey = (userId, server) => `${SELECTED_PREFIX}${userId}:${server || 'all'}`

function read(storage, key) {
  try {
    return storage?.getItem(key) || ''
  } catch {
    return ''
  }
}

function write(storage, key, value) {
  try {
    if (value) storage?.setItem(key, value)
    else storage?.removeItem(key)
  } catch {
    // Remembering the character is a convenience.
  }
}

export function storedMain(userId, storage = globalThis.localStorage) {
  return userId ? read(storage, mainKey(userId)) : ''
}

export function storeMain(userId, characterId, storage = globalThis.localStorage) {
  if (userId) write(storage, mainKey(userId), characterId || NO_MAIN)
}

export function storedSelection(userId, server = '', storage = globalThis.localStorage) {
  return userId ? read(storage, selectedKey(userId, server)) : ''
}

export function storeSelection(userId, server, characterId, storage = globalThis.localStorage) {
  if (userId) write(storage, selectedKey(userId, server), characterId)
}

// The player's main among all their characters: the one they starred here,
// else the one Guildweaver marks as main, else none. A starred character
// that is gone (deleted, or another account's) is ignored.
export function resolveMain(characters = [], stored = '') {
  if (stored === NO_MAIN) return ''
  if (stored && characters.some((entry) => entry.id === stored)) return stored
  return characters.find((entry) => entry.isMain)?.id || ''
}

// The active character on a server: the URL's (a deep link), else the one
// last chosen on that server, else the main when it plays there, else the
// first. Ids that are not on the server are ignored.
export function pickActive({ characters = [], requested = '', selected = '', mainId = '' } = {}) {
  const find = (id) => (id ? characters.find((entry) => entry.id === id) : null)
  return find(requested) || find(selected) || find(mainId) || characters[0] || null
}

// The main first, then the rest in their order: how lists of the player's
// characters read everywhere in the shell.
export function mainFirst(characters = [], mainId = '') {
  const main = characters.find((entry) => entry.id === mainId)
  return main ? [main, ...characters.filter((entry) => entry !== main)] : characters
}

// The shell's context value for a signed-in player. Guests (no userId) get
// the empty default and nothing is read or remembered for them.
export function useActiveCharacterState({ userId = '', characters = [], server = '', requested = '' } = {}) {
  // Bumped after this tab remembers a choice, to read it back.
  const [, setVersion] = useState(0)
  const onServer = useMemo(() => characters.filter((entry) => onServerKey(entry, server)), [characters, server])
  const starred = storedMain(userId)
  const selected = storedSelection(userId, server)
  const mainId = useMemo(() => resolveMain(characters, starred), [characters, starred])
  const character = useMemo(() => pickActive({ characters: onServer, requested, selected, mainId }), [onServer, requested, selected, mainId])
  const ordered = useMemo(() => mainFirst(onServer, mainId), [onServer, mainId])

  const select = useCallback((id) => {
    storeSelection(userId, server, id)
    setVersion((value) => value + 1)
  }, [userId, server])
  const setMain = useCallback((id) => {
    storeMain(userId, id)
    setVersion((value) => value + 1)
  }, [userId])

  return useMemo(() => (userId
    ? { character, characters: ordered, mainCharacterId: mainId, select, setMain }
    : NONE), [userId, character, ordered, mainId, select, setMain])
}
