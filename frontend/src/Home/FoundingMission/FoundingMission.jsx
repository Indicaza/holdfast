import { useSession } from '../../Auth/sessionContext.js'
import { hasGuildPageAccess } from '../../Features/guildFeatures.js'
import { foundingMission } from '../recruitmentContent.js'
import { foundingMissionAction } from './foundingMissionAction.js'
import { useGuildHref } from '../../Guild/guildContext.js'
import './FoundingMission.css'

function FoundingMission({ onJoin }) {
  const session = useSession()
  const { status, refresh } = session
  const member = hasGuildPageAccess(session)
  const action = foundingMissionAction(member, useGuildHref()('/quests'))

  return (
    <section
      className="founding-mission"
      aria-labelledby="founding-mission-title"
    >
      <div className="founding-mission__marker" aria-hidden="true">
        I
      </div>

      <div className="founding-mission__copy">
        <p className="founding-mission__eyebrow">{foundingMission.eyebrow}</p>
        <h2 id="founding-mission-title">{foundingMission.title}</h2>
        <p>{foundingMission.description}</p>
      </div>

      {status !== 'ready' ? (
        <button className="founding-mission__action" type="button" disabled={status === 'loading'} onClick={refresh}>
          {status === 'loading' ? 'Checking session…' : 'Retry connection'}
        </button>
      ) : member ? (
        <a className="founding-mission__action" href={action.href}>
          {action.label}
        </a>
      ) : (
        <button
          className="founding-mission__action"
          type="button"
          onClick={onJoin}
        >
          {action.label}
        </button>
      )}
    </section>
  )
}

export default FoundingMission
