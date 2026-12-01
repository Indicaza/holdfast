import { WowIcon } from '../WowAssets/WowIcon.jsx'
import './CharacterClassIcon.css'

export default function CharacterClassIcon({ className, iconFileId, size, frameClass }) {
  const initials = String(className || '').trim().slice(0, 2).toUpperCase()
  return (
    <span className={`character-class-icon ${frameClass}`} aria-hidden="true">
      {iconFileId ? <WowIcon iconFileId={iconFileId} label={className} size={size} /> : null}
      <span className="character-class-icon__fallback">{initials || '–'}</span>
    </span>
  )
}
