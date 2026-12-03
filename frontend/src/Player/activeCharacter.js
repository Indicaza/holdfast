import { createContext, useContext } from 'react'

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
