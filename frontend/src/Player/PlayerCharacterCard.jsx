import { useId, useRef } from 'react'

import { raceScene } from '../Intelligence/characterArt.js'
import { characterClassLabel, classIdentity } from '../Intelligence/classIdentity.js'
import CharacterClassIcon from '../Intelligence/CharacterClassIcon.jsx'
import { withCharacter } from './Dungeons/atlasModel.js'
import { characterName, professionNames } from './characterRoster.js'
import { relativeTime } from './playerModel.js'
import { Icon } from './ui.jsx'

export default function PlayerCharacterCard({ character, onOpen, showServer }) {
  const titleId = useId()
  const mediaRef = useRef(null)
  const identity = classIdentity(character.className)
  const scene = raceScene(character.race)
  const professions = professionNames(character)
  const kind = characterClassLabel(character)
  const lastSync = character.lastSeenAt && new Date(character.lastSeenAt)
  const synced = lastSync && Number.isFinite(lastSync.getTime())

  function open(event) {
    if (!onOpen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const bounds = event.currentTarget.getBoundingClientRect()
    const artworkHeight = mediaRef.current?.getBoundingClientRect().height
    onOpen(character.id, { bounds, scene, artworkHeight })
  }

  return (
    <a
      className="gw-char gw-glass"
      aria-labelledby={titleId}
      href={withCharacter(window.location.href, character.id)}
      onClick={open}
      style={{ '--class-color': identity.iconFileId ? identity.color : 'var(--gw-dim)' }}
    >
      <span className="gw-char__media" ref={mediaRef}>
        {scene ? <img className="gw-char__scene" src={scene} alt="" loading="lazy" /> : null}
        {character.isMain ? <span className="gw-char__main">Main</span> : null}
        <CharacterClassIcon className={character.className} iconFileId={identity.iconFileId} size={44} frameClass="gw-char__class-icon" />
      </span>
      <span className="gw-char__body">
        <span className="gw-char__identity">
          <strong className="gw-char__name" id={titleId}>{characterName(character)}</strong>
          {character.level ? <span className="gw-char__level">Level {character.level}</span> : null}
        </span>
        <span className="gw-char__kind">{kind || 'Class not synced yet'}</span>
        {professions.length ? (
          <span className="gw-char__professions"><Icon name="craft" size={15} /><span>{professions.join(' · ')}</span></span>
        ) : null}
      </span>
      <span className="gw-char__footer">
        {showServer && character.realm ? <span>{character.realm}</span> : null}
        {synced ? <time dateTime={lastSync.toISOString()} title={lastSync.toLocaleString()}>Synced {relativeTime(character.lastSeenAt)}</time> : <span>Never synced</span>}
        <span className="gw-char__open" aria-hidden="true">View profile <Icon name="chevron" size={18} /></span>
      </span>
    </a>
  )
}
