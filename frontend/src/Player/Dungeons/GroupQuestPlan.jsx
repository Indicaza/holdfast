import { useMemo, useState } from 'react'

import { CLASSES, GROUP_ACTION_COPY, MEMBER_STATE_COPY, RACES, enteredMember, groupQuestPlanModel, namesText } from './groupQuestPlanModel.js'
import { WaypointLink } from './QuestPlan.jsx'
import { useWishlistMutation } from './useAtlasData.js'
import './GroupQuestPlan.css'

// Quest preparation for a group: the player's own characters (from their
// synced quest state) and anyone else added by hand (only who they are, so
// their quests show as not known). Who already has each dungeon quest, who
// could share it with whom, who must fetch it from the giver, and where it
// is turned in. Another player's synced quests are never read: they are
// personal to their account.

const MAX_MEMBERS = 10

function Where({ person, missing }) {
  if (!person) return <span className="gw-muted">{missing}</span>
  return (
    <span className="gw-qgroup__where">
      {person.name || 'Unnamed'}
      {person.waypoint ? <> <WaypointLink waypoint={person.waypoint} /></> : <span className="gw-muted">: location not in our data</span>}
    </span>
  )
}

function actionLine(quest) {
  if (quest.action === 'share') return `${namesText(quest.sharers)} can share it with ${namesText(quest.receive)}.`
  if (quest.action === 'pickup') {
    const why = quest.shareable === 'yes' ? 'nobody in the group has it yet' : quest.shareable === 'no' ? 'it cannot be shared' : 'whether it can be shared is not known'
    return `${namesText(quest.pickup)} must pick it up (${why}).`
  }
  if (quest.action === 'blocked') return `${namesText(quest.blocked)} must finish an earlier quest first.`
  if (quest.action === 'unknown') return `Not known for ${namesText(quest.unknown)}.`
  if (quest.action === 'ready') return `${namesText(quest.holders)} ${quest.holders.length === 1 ? 'has' : 'have'} it.`
  return 'Done by everyone who can take it.'
}

function QuestRow({ quest, members }) {
  return (
    <tr className={`gw-qgroup__row gw-qgroup__row--${quest.action}`} data-quest={quest.questId}>
      <th scope="row" className="gw-qgroup__quest">
        <strong>{quest.name}</strong>
        <span className={`gw-tag gw-tag--${quest.action === 'ready' || quest.action === 'none' ? 'ok' : quest.action === 'share' || quest.action === 'pickup' ? 'warn' : 'quiet'}`}>{GROUP_ACTION_COPY[quest.action]}</span>
        <p className="gw-qgroup__line">{actionLine(quest)}</p>
        <dl className="gw-qgroup__facts">
          <dt>Pick up</dt>
          <dd>{quest.giver ? <Where person={quest.giver} /> : quest.startsFromItem ? <span className="gw-muted">Starts from an item ({quest.startsFromItem}): location not in our data</span> : <span className="gw-muted">Quest giver not in our data</span>}</dd>
          <dt>Shareable</dt>
          <dd>{quest.shareable === 'yes' ? 'Yes' : quest.shareable === 'no' ? 'No' : <span className="gw-muted">Not known</span>}</dd>
          <dt>Objectives</dt>
          <dd>{quest.objectivesInside ? 'Inside the dungeon' : <span className="gw-muted">Where they are is not in our data</span>}</dd>
          <dt>Turn in</dt>
          <dd><Where person={quest.turnIn} missing="Not in our data" /></dd>
        </dl>
      </th>
      {quest.cells.map((cell, index) => {
        const copy = MEMBER_STATE_COPY[cell.state]
        const detail = cell.state === 'accepted' && cell.objectivesComplete === true ? 'ready to turn in'
          : cell.state === 'accepted' && cell.objectivesComplete === false ? 'objectives not done'
            : cell.blockedBy.length ? `after ${cell.blockedBy.join(', ')}` : ''
        return (
          <td key={cell.key} className={`gw-qgroup__cell gw-qgroup__cell--${cell.state}`} aria-label={`${members[index].name}: ${copy.label}${detail ? `, ${detail}` : ''}`}>
            <span className={`gw-tag gw-tag--${copy.tone}`}>{copy.label}</span>
            {detail ? <span className="gw-qgroup__detail">{detail}</span> : null}
          </td>
        )
      })}
    </tr>
  )
}

function QuestTable({ title, quests, members }) {
  if (!quests.length) return null
  return (
    <div className="gw-qgroup__tablewrap">
      <table className="gw-qgroup__table">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">Quest</th>
            {members.map((member) => (
              <th scope="col" key={member.key}>
                {member.name}
                {member.source === 'entered' ? <span className="gw-muted gw-qgroup__who"> added by hand</span>
                  : member.synced ? null : <span className="gw-muted gw-qgroup__who"> no quests synced</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{quests.map((quest) => <QuestRow key={quest.questId} quest={quest} members={members} />)}</tbody>
      </table>
    </div>
  )
}

function AddMember({ onAdd, disabled }) {
  const [draft, setDraft] = useState({ name: '', race: '', classToken: '', level: '' })
  const set = (field) => (event) => setDraft((current) => ({ ...current, [field]: event.target.value }))
  const submit = (event) => {
    event.preventDefault()
    onAdd(enteredMember(draft))
    setDraft({ name: '', race: '', classToken: '', level: '' })
  }
  return (
    <form className="gw-qgroup__add" onSubmit={submit} aria-label="Add a group member by hand">
      <input className="gw-input" value={draft.name} onChange={set('name')} placeholder="Name" maxLength={40} aria-label="Member name" />
      <select className="gw-input" value={draft.race} onChange={set('race')} aria-label="Member race">
        <option value="">Race not known</option>
        {RACES.map(([token, label]) => <option key={token} value={token}>{label}</option>)}
      </select>
      <select className="gw-input" value={draft.classToken} onChange={set('classToken')} aria-label="Member class">
        <option value="">Class not known</option>
        {CLASSES.map(([token, label]) => <option key={token} value={token}>{label}</option>)}
      </select>
      <input className="gw-input gw-qgroup__level" value={draft.level} onChange={set('level')} inputMode="numeric" placeholder="Level" aria-label="Member level" />
      <button type="submit" className="gw-btn gw-btn--sm gw-tactile" disabled={disabled}>Add</button>
    </form>
  )
}

export default function GroupQuestPlan({ instanceId, character = null, characters = [] }) {
  const mutate = useWishlistMutation()
  const [chosen, setChosen] = useState(() => (character?.id ? [character.id] : []))
  const [entered, setEntered] = useState([])
  const [state, setState] = useState({ status: 'idle', data: null, error: '' })
  const model = useMemo(() => groupQuestPlanModel(state.data), [state.data])
  const size = chosen.length + entered.length
  const toggle = (id) => setChosen((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]))
  const build = async () => {
    setState((current) => ({ ...current, status: 'loading', error: '' }))
    try {
      const data = await mutate(`/api/player/loot/dungeons/${encodeURIComponent(instanceId)}/group-plan`, 'POST', { characters: chosen, members: entered })
      setState({ status: data ? 'ready' : 'idle', data, error: '' })
    } catch (error) {
      setState({ status: 'error', data: null, error: error?.status === 404 ? 'This dungeon has no quest list, or a character is not yours.' : 'The group plan could not be built.' })
    }
  }
  return (
    <section className="gw-qgroup" aria-label="Plan for a group">
      <p className="gw-muted gw-qplan__note">
        Your own characters use the quests Guildweaver synced for them. Anyone else is added by hand: Guildweaver does not read other players&apos; quest logs, so their quests show as not known.
      </p>
      {characters.length ? (
        <fieldset className="gw-qgroup__pick">
          <legend>Your characters</legend>
          {characters.map((option) => (
            <label key={option.id} className="gw-loot__check">
              <input className="gw-checkbox" type="checkbox" checked={chosen.includes(option.id)} onChange={() => toggle(option.id)}
                disabled={!chosen.includes(option.id) && size >= MAX_MEMBERS} />
              {option.name}{option.level ? ` · ${option.level}` : ''}
            </label>
          ))}
        </fieldset>
      ) : null}
      {entered.length ? (
        <ul className="gw-qgroup__entered">
          {entered.map((member, index) => (
            <li key={`${member.name}-${index}`}>
              {member.name || `Member ${index + 1}`}
              <span className="gw-muted"> {[member.level ? `level ${member.level}` : '', RACES.find(([token]) => token === member.race)?.[1], CLASSES.find(([token]) => token === member.classToken)?.[1]].filter(Boolean).join(' ') || 'nothing known'}</span>
              <button type="button" className="gw-link" onClick={() => setEntered((current) => current.filter((_, at) => at !== index))} aria-label={`Remove ${member.name || `member ${index + 1}`}`}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      <AddMember onAdd={(member) => setEntered((current) => [...current, member])} disabled={size >= MAX_MEMBERS} />
      <div className="gw-qplan__tools">
        <button type="button" className="gw-btn gw-btn--sm gw-tactile" onClick={build} disabled={!size || state.status === 'loading'}>
          {state.status === 'loading' ? 'Building…' : model ? 'Update the group plan' : 'Build the group plan'}
        </button>
      </div>
      {state.error ? <p className="gw-qplan__fresh gw-qplan__fresh--warn" role="alert">{state.error}</p> : null}
      {model ? (
        <div className="gw-qgroup__result" role="status">
          {model.questList === 'unknown' ? <p className="gw-muted">No quest list is known for this dungeon yet. That does not mean it has none.</p> : null}
          {!model.quests.length && model.questList !== 'unknown' ? <p className="gw-muted">No dungeon quest applies to this group.</p> : null}
          <QuestTable title="Dungeon quests" quests={model.dungeonQuests} members={model.members} />
          {model.optionalQuests.length ? (
            <details className="gw-qplan__extra">
              <summary><h4>Optional quests</h4><span className="gw-tag gw-tag--quiet">{model.optionalQuests.length}</span></summary>
              <QuestTable title="Optional quests" quests={model.optionalQuests} members={model.members} />
            </details>
          ) : null}
          {model.hiddenNotForGroup ? <p className="gw-muted gw-qplan__fresh">{model.hiddenNotForGroup} quest{model.hiddenNotForGroup === 1 ? ' is' : 's are'} not for anyone in this group (faction, race, class or level) and {model.hiddenNotForGroup === 1 ? 'is' : 'are'} left out.</p> : null}
          <p className="gw-muted gw-qplan__source">Sharing needs the quest in the sharer&apos;s log, the quest to be shareable, and the other member to meet its requirements and chain. Quest facts are Classic reference data, not checked on Forever.</p>
        </div>
      ) : null}
    </section>
  )
}
