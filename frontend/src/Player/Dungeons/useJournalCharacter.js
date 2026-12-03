import { useEffect, useMemo } from 'react'

import { navigate } from '../../Navigation/navigation.js'
import { resolveActive, useActiveCharacter } from '../activeCharacter.js'
import { onServerKey } from '../playerModel.js'
import { withCharacter } from './atlasModel.js'

// The character the Journal works for: a ?character= deep link when it
// names one of the player's characters on this server, else the shell's
// active character, else the first. With a shell providing the active
// character, a deep link is adopted (select) and then dropped from the URL,
// so the sidebar's choice is never pinned by a stale link.
export function useJournalCharacter(characters = [], server = '', requested = '') {
  const active = useActiveCharacter()
  const mine = useMemo(() => characters.filter((entry) => onServerKey(entry, server)), [characters, server])
  const character = resolveActive(mine, requested, active.character)
  const provided = active.characters.length > 0
  const adopt = provided && requested && mine.some((entry) => entry.id === requested) ? requested : ''
  const { select } = active
  useEffect(() => {
    if (!adopt || typeof window === 'undefined') return
    select(adopt)
    navigate(withCharacter(`${window.location.pathname}${window.location.search}${window.location.hash}`, ''), { preserveScroll: true, replace: true })
  }, [adopt, select])
  return { character, mine }
}
