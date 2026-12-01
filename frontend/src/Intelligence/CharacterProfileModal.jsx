import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useLiveResource } from '../Live/useLiveResource.js'
import Modal from '../Modal/Modal.jsx'
import CharacterProfile, { CharacterHeader } from './CharacterProfile.jsx'
import { characterClassLabel, classIdentity } from './classIdentity.js'
import EmptyTelemetry from './EmptyTelemetry.jsx'
import { formatSyncAge, normalizeArmory } from './model.js'
import CharacterClassIcon from './CharacterClassIcon.jsx'
import { animateCharacterProfile } from './characterProfileMotion.js'
import './CharacterProfileModal.css'
import './WorkspaceCharacterProfile.css'

const EMPTY_ARMORY = normalizeArmory({})
const RECIPE_SECTIONS = new Set(['profession_books', 'professions'])

function mergeGameData(base = {}, extra = {}) {
  const merged = { ...base }
  for (const [bucket, entries] of Object.entries(extra || {})) {
    const current = merged[bucket]
    merged[bucket] = current && typeof current === 'object' && !Array.isArray(current) && entries && typeof entries === 'object' && !Array.isArray(entries)
      ? { ...entries, ...current }
      : current ?? entries
  }
  return merged
}

function AppCharacterHeader({ character, loading }) {
  const identity = classIdentity(character.className)
  const kind = characterClassLabel(character)
  const facts = [character.level ? `Level ${character.level}` : '', kind, character.realm].filter(Boolean)
  const synced = character.lastSeenAt ? new Date(character.lastSeenAt) : null
  return (
    <header className="armory-app-head">
      <CharacterClassIcon className={character.className} iconFileId={identity.iconFileId} size={44} frameClass="armory-app-head__icon" />
      <div className="armory-app-head__text">
        <h2>
          {loading ? 'Character profile' : character.name}
          {character.isMain ? <span className="armory-app-head__main" role="img" aria-label="Main character">★</span> : null}
        </h2>
        {facts.length ? <p>{facts.join(' · ')}</p> : null}
      </div>
      {!loading ? (
        <p className="armory-app-head__sync" title={synced && !Number.isNaN(synced.getTime()) ? synced.toLocaleString() : undefined}>
          {formatSyncAge(character.lastSeenAt)}
        </p>
      ) : null}
    </header>
  )
}

function CharacterProfileSections({ snapshot, armory, characterId, url, tab, onTabChange, workspace }) {
  const inProfessions = tab === 'professions' || tab === 'recipes'
  const [recipesWanted, setRecipesWanted] = useState(inProfessions)
  const matchesRecipes = useCallback(
    (event) => event.entityId === characterId && (event.detail?.sections || []).some((section) => RECIPE_SECTIONS.has(section)),
    [characterId],
  )
  const recipeBook = useLiveResource(`${url}/recipes`, { topics: ['armory'], matches: matchesRecipes, enabled: recipesWanted })

  useEffect(() => {
    if (inProfessions) setRecipesWanted(true)
  }, [inProfessions])

  const profile = useMemo(() => {
    const recipes = recipeBook.data
    return {
      ...(recipes ? normalizeArmory({ ...snapshot, recipes: recipes.recipes, gameData: mergeGameData(snapshot.gameData, recipes.gameData) }) : armory),
      recipesStatus: recipes ? 'ready' : recipeBook.status === 'idle' ? 'loading' : recipeBook.status,
    }
  }, [snapshot, armory, recipeBook.data, recipeBook.status])

  return <CharacterProfile armory={profile} tab={tab} onTabChange={onTabChange} workspace={workspace} />
}

function CharacterSwitcher({ characters, characterId, onSelect }) {
  const labelId = useId()
  if (!onSelect || !characters || characters.length < 2) return null
  const inScope = characters.some((character) => character.id === characterId)
  return (
    <label className="armory-switcher">
      <span id={labelId}>Switch character</span>
      <select
        aria-labelledby={labelId}
        className="gw-recessed"
        value={inScope ? characterId : ''}
        onChange={(event) => onSelect(event.target.value)}
      >
        {!inScope ? <option value="" disabled>Choose a character</option> : null}
        {characters.map((character) => (
          <option key={character.id} value={character.id}>
            {[character.name, character.realm].filter(Boolean).join(' · ')}
          </option>
        ))}
      </select>
    </label>
  )
}

function OpenCharacterProfile({ characterId, onClose, apiBase, appearance, initialTab, characters, onSelectCharacter, takeCardOrigin }) {
  const [tab, setTab] = useState(initialTab)
  const shellRef = useRef(null)

  useLayoutEffect(() => {
    if (!takeCardOrigin) return
    let cleanup
    const frame = window.requestAnimationFrame(() => {
      const origin = takeCardOrigin(characterId)
      const panel = shellRef.current?.closest('[role="dialog"]')
      if (origin && panel) cleanup = animateCharacterProfile(panel, origin)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      cleanup?.()
    }
  }, [characterId, takeCardOrigin])
  const url = `${apiBase}/${encodeURIComponent(characterId)}`
  const matches = useCallback((event) => event.entityId === characterId, [characterId])
  const { status, data, reload } = useLiveResource(url, { topics: ['armory'], matches })
  const ready = status === 'ready' && data?.character?.id === characterId
  const loading = status === 'loading' || (status === 'ready' && !ready)
  const armory = useMemo(() => ready ? normalizeArmory(data) : EMPTY_ARMORY, [ready, data])
  const character = armory.character
  const title = ready ? character.name : 'Character profile'
  const workspace = appearance === 'app'
  const identity = classIdentity(character.className)

  useEffect(() => {
    if (!workspace) setTab(initialTab)
  }, [characterId, initialTab, workspace])

  return (
    <Modal title={title} ariaLabel={title} hideHeader size="armory" align="left" onClose={onClose}>
      <div
        ref={shellRef}
        className={workspace ? 'armory-shell armory-shell--app gw-embed' : 'armory-shell'}
        style={ready && (!workspace || identity.iconFileId) ? { '--armory-class-color': identity.color } : undefined}
      >
        {workspace ? (
          <div className="armory-app-bar">
            <AppCharacterHeader character={character} loading={!ready} />
            <CharacterSwitcher characters={characters} characterId={characterId} onSelect={onSelectCharacter} />
          </div>
        ) : <CharacterHeader character={character} stats={armory.stats} loading={!ready} />}
        {ready ? (
          <CharacterProfileSections key={characterId} snapshot={data} armory={armory} characterId={characterId} url={url} tab={tab} onTabChange={setTab} workspace={workspace} />
        ) : (
          <div className="armory-shell__state">
            {loading ? <p className="armory-state" role="status">Loading character profile…</p> : null}
            {status === 'error' ? (
              <EmptyTelemetry title="The profile could not be loaded.">
                {workspace ? <button type="button" className="gw-tactile armory-retry" onClick={reload}>Try again</button> : 'Try again in a moment.'}
              </EmptyTelemetry>
            ) : null}
            {status === 'missing' ? <EmptyTelemetry title="Character not found.">This character may not have synced yet, or it was removed.</EmptyTelemetry> : null}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default function CharacterProfileModal({
  characterId,
  onClose,
  apiBase = '/api/intelligence/characters',
  appearance = 'game',
  initialTab = 'equipment',
  characters,
  onSelectCharacter,
  takeCardOrigin,
}) {
  if (!characterId) return null
  return (
    <OpenCharacterProfile
      key={initialTab}
      characterId={characterId}
      onClose={onClose}
      apiBase={apiBase}
      appearance={appearance}
      initialTab={initialTab}
      characters={characters}
      onSelectCharacter={onSelectCharacter}
      takeCardOrigin={takeCardOrigin}
    />
  )
}
