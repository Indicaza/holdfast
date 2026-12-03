import { useId, useMemo, useState } from 'react'

import { useLiveResource } from '../Live/useLiveResource.js'
import { useActiveCharacter } from './activeCharacter.js'
import PlayerCharacterCard, { MainToggle } from './PlayerCharacterCard.jsx'
import { characterName, professionNames } from './characterRoster.js'
import { PLAYER_TOPICS, playerApiUrl } from './playerModel.js'
import { EmptyState, ErrorState, Icon, SkeletonRows } from './ui.jsx'
import './PlayerCharacters.css'

const SORT_OPTIONS = [
  { key: 'name', label: 'Character', defaultDirection: 'asc' },
  { key: 'level', label: 'Level', defaultDirection: 'desc' },
  { key: 'class', label: 'Class', defaultDirection: 'asc' },
  { key: 'server', label: 'Server', defaultDirection: 'asc' },
  { key: 'professions', label: 'Professions', defaultDirection: 'desc' },
  { key: 'synced', label: 'Last synced', defaultDirection: 'desc' },
]

const SORT_VALUE = {
  name: (character) => characterName(character).toLowerCase(),
  level: (character) => Number(character.level) || 0,
  class: (character) => `${character.className || ''} ${character.race || ''}`.toLowerCase(),
  server: (character) => `${character.realm || ''} ${characterName(character)}`.toLowerCase(),
  professions: (character) => professionNames(character).length,
  synced: (character) => Date.parse(character.lastSeenAt) || 0,
}

function sortCharacters(characters, { key, direction }) {
  const value = SORT_VALUE[key] || SORT_VALUE.level
  const sign = direction === 'asc' ? 1 : -1
  return [...characters].sort((left, right) => {
    const a = value(left)
    const b = value(right)
    if (a < b) return -sign
    if (a > b) return sign
    return characterName(left).localeCompare(characterName(right))
  })
}

export default function PlayerCharacters({ server, onOpenCharacter }) {
  const sortLabel = useId()
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState({ key: 'level', direction: 'desc' })
  const { mainCharacterId, setMain } = useActiveCharacter()
  const { status, data } = useLiveResource(playerApiUrl('characters', server), { topics: PLAYER_TOPICS })
  const characters = useMemo(() => data?.characters || [], [data])
  const normalized = query.trim().toLowerCase()
  const options = server ? SORT_OPTIONS.filter((option) => option.key !== 'server') : SORT_OPTIONS
  const activeSort = server && sort.key === 'server' ? { key: 'level', direction: 'desc' } : sort
  const { key: sortKey, direction } = activeSort
  const shown = useMemo(() => {
    const matching = normalized
      ? characters.filter((character) => [characterName(character), character.className, character.spec, character.race, character.realm, character.guildName, ...professionNames(character)]
        .some((value) => String(value || '').toLowerCase().includes(normalized)))
      : characters
    return sortCharacters(matching, { key: sortKey, direction })
  }, [characters, normalized, sortKey, direction])

  function changeSort(event) {
    const option = options.find(({ key }) => key === event.target.value)
    setSort({ key: option.key, direction: option.defaultDirection })
  }

  return (
    <div className="gw-stack" id="gw-your-characters">
      <div className="gw-character-tools">
        <label className="gw-input gw-recessed gw-character-tools__search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Filter your characters" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by name, class, realm or profession" />
        </label>
        {status === 'ready' ? (
          <>
            <p className="gw-character-tools__count" role="status">
              {normalized ? `${shown.length} of ${characters.length}` : characters.length} character{characters.length === 1 ? '' : 's'}
            </p>
            {characters.length > 1 ? (
              <div className="gw-character-tools__sort">
                <label className="gw-select gw-recessed">
                  <span id={sortLabel}>Sort by</span>
                  <select aria-labelledby={sortLabel} value={sortKey} onChange={changeSort}>
                    {options.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
                  </select>
                </label>
                <button
                  className="gw-tactile gw-character-tools__direction"
                  type="button"
                  aria-label="Descending sort"
                  aria-pressed={direction === 'desc'}
                  onClick={() => setSort({ key: sortKey, direction: direction === 'asc' ? 'desc' : 'asc' })}
                >
                  <Icon name={direction === 'asc' ? 'arrowUp' : 'arrowDown'} size={16} />
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {status === 'loading' ? <SkeletonRows rows={6} label="Loading your characters" /> : null}
      {status === 'error' ? <ErrorState>Your characters could not be loaded.</ErrorState> : null}
      {status === 'ready' && !characters.length ? (
        <EmptyState title={server ? 'No characters on this server yet.' : 'No characters synced yet.'} icon="characters">
          A character appears after you <kbd>/reload</kbd> or log out with it while Guildweaver is running.
        </EmptyState>
      ) : null}
      {status === 'ready' && characters.length > 0 && !shown.length ? (
        <EmptyState title="No characters match." icon="search">Try a different name, class, realm or profession.</EmptyState>
      ) : null}
      {shown.length ? (
        <ul className="gw-char-grid" role="list" aria-label="Your characters">
          {shown.map((character) => (
            <li key={character.id} className="gw-char-slot">
              <PlayerCharacterCard character={character} onOpen={onOpenCharacter} showServer={!server} main={character.id === mainCharacterId} />
              <MainToggle character={character} main={character.id === mainCharacterId} onChange={setMain} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
