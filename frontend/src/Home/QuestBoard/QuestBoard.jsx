import { useEffect, useMemo, useState } from 'react'
import { apiJson } from '../../Api/apiClient.js'
import { useSession } from '../../Auth/sessionContext.js'
import { holdfastOnly } from '../../Features/guildFeatures.js'
import { useQuestSignup } from '../../Quests/QuestSignupFlow.jsx'
import FoundingMission from '../FoundingMission/FoundingMission.jsx'
import './QuestBoard.css'
import { useGuildHref } from '../../Guild/guildContext.js'

const MAX_VISIBLE_ASSIGNMENTS = 5
const MAX_VISIBLE_REWARD_ITEMS = 3
const QUESTS_CHANGED_KEY = 'holdfast:quests-changed'
const EMPTY_CATALOG = { focusedQuestId: '', quests: [] }

function toRoman(value) {
  const numerals = [
    ['M', 1000], ['CM', 900], ['D', 500], ['CD', 400], ['C', 100], ['XC', 90],
    ['L', 50], ['XL', 40], ['X', 10], ['IX', 9], ['V', 5], ['IV', 4], ['I', 1],
  ]
  let remaining = value
  let result = ''

  for (const [symbol, amount] of numerals) {
    while (remaining >= amount) {
      result += symbol
      remaining -= amount
    }
  }

  return result
}

function priorityOf(objective) {
  if (objective.priority) return objective.priority
  const value = String(objective.status || '').toLowerCase()
  if (value === 'critical' || value === 'current') return 'Main'
  if (value === 'high') return 'High'
  if (value === 'low') return 'Low'
  return 'Medium'
}

function questProgress(quest) {
  const completed =
    quest.completedObjectives ??
    quest.objectives.filter((objective) => objective.completed).length
  const total = quest.objectiveCount ?? quest.objectives.length
  return { completed, total }
}

function Assignment({ assignment, objectiveTitle, onSelfClick }) {
  const isOpen = assignment.name === 'Open'
  const className = `quest-board__assignee${
    isOpen ? ' quest-board__assignee--open' : ''
  }${assignment.isSelf ? ' quest-board__assignee--self' : ''}`
  const label = assignment.isSelf
    ? `Leave ${objectiveTitle}`
    : `${assignment.name}: ${assignment.responsibility}. ${assignment.detail}`

  const content = (
    <>
      {assignment.avatar ? (
        <img
          className="quest-board__avatar quest-board__avatar--image"
          src={assignment.avatar}
          alt=""
          width="40"
          height="40"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <span className="quest-board__avatar" aria-hidden="true">
          {assignment.initials}
        </span>
      )}
      <span className="quest-board__tooltip" role="tooltip">
        <strong>{assignment.name}</strong>
        <span>{assignment.responsibility}</span>
        <small>
          {assignment.isSelf
            ? 'Click your portrait to leave this objective'
            : assignment.detail}
        </small>
      </span>
    </>
  )

  if (assignment.isSelf && onSelfClick) {
    return (
      <button
        className={`${className} quest-board__assignee--action`}
        type="button"
        aria-label={label}
        onClick={onSelfClick}
      >
        {content}
      </button>
    )
  }

  return (
    <span className={className} tabIndex="0" aria-label={label}>
      {content}
    </span>
  )
}

function SignupSlot({ objectiveTitle, onClick }) {
  return (
    <button
      className="quest-board__assignee quest-board__assignee--open quest-board__signup-slot"
      type="button"
      aria-label={`Sign up for ${objectiveTitle}`}
      onClick={onClick}
    >
      <span
        className="quest-board__avatar quest-board__avatar--signup"
        aria-hidden="true"
      >
        +
      </span>
      <span className="quest-board__tooltip" role="tooltip">
        <strong>Sign up</strong>
        <span>Claim this objective</span>
      </span>
    </button>
  )
}

function Reward({ reward, approval }) {
  const items = reward?.items ?? []
  const visibleItems = items.slice(0, MAX_VISIBLE_REWARD_ITEMS)
  const hiddenItemCount = Math.max(0, items.length - visibleItems.length)
  const pending = approval?.status === 'pending'
  const approved = approval?.status === 'approved'

  if (!reward || (!reward.rep && !reward.marks && !items.length)) {
    return null
  }

  return (
    <div className={
      pending
        ? 'quest-board__reward quest-board__reward--pending'
        : 'quest-board__reward'
    }>
      <div className="quest-board__reward-values">
        {reward.rep > 0 ? <span><strong>{reward.rep}</strong> Rep</span> : null}
        {reward.marks > 0 ? <span><strong>{reward.marks}</strong> Marks</span> : null}
        {visibleItems.map((item) => (
          <span
            key={`${item.name}-${item.quantity}`}
            title={`${item.quantity}× ${item.name}`}
          >
            <strong>{item.quantity}×</strong> {item.name}
          </span>
        ))}
        {hiddenItemCount ? (
          <span
            className="quest-board__reward-overflow"
            title={items
              .slice(MAX_VISIBLE_REWARD_ITEMS)
              .map((item) => `${item.quantity}× ${item.name}`)
              .join(' · ')}
          >
            +{hiddenItemCount} more
          </span>
        ) : null}
      </div>
      {pending ? (
        <small className="quest-board__reward-status quest-board__reward-status--pending">
          Pending approval
        </small>
      ) : approved ? (
        <small
          className="quest-board__reward-status quest-board__reward-status--approved"
          title={
            approval?.approvedBy
              ? `Approved by ${approval.approvedBy}`
              : 'Approved reward'
          }
        >
          Approved
        </small>
      ) : null}
    </div>
  )
}

function QuestBoard({ onJoin }) {
  const session = useSession()
  const guildPath = useGuildHref()
  const [catalog, setCatalog] = useState(EMPTY_CATALOG)
  const [loaded, setLoaded] = useState(false)
  const signup = useQuestSignup({ catalog, setCatalog })

  useEffect(() => {
    if (session.status !== 'ready') return undefined
    let active = true

    function applyCatalog(nextCatalog) {
      if (!active) return
      setCatalog(nextCatalog?.quests ? nextCatalog : EMPTY_CATALOG)
      setLoaded(true)
    }

    async function loadCatalog() {
      try {
        const result = await apiJson(
          session.authenticated ? '/api/quests/member' : '/api/quests',
        )
        applyCatalog(result)
      } catch {
        if (active) setLoaded(true)
      }
    }

    function handleStorage(event) {
      if (event.key === QUESTS_CHANGED_KEY) loadCatalog()
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') loadCatalog()
    }

    loadCatalog()
    window.addEventListener('focus', loadCatalog)
    window.addEventListener('storage', handleStorage)
    window.addEventListener(QUESTS_CHANGED_KEY, loadCatalog)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      active = false
      window.removeEventListener('focus', loadCatalog)
      window.removeEventListener('storage', handleStorage)
      window.removeEventListener(QUESTS_CHANGED_KEY, loadCatalog)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [session.authenticated, session.status])

  const featuredQuest = useMemo(() => {
    if (!catalog.focusedQuestId) return null
    return (
      catalog.quests.find((quest) => quest.id === catalog.focusedQuestId) ?? null
    )
  }, [catalog])

  if (!loaded) return null
  if (!featuredQuest) return <FoundingMission onJoin={onJoin} />

  const { completed: completedObjectives, total: objectiveCount } =
    questProgress(featuredQuest)

  return (
    <>
    <section className="quest-board" aria-labelledby="quest-board-title">
      <header className="quest-board__header">
        <div className="quest-board__heading">
          <div className="quest-board__quest-line">
            <p className="quest-board__eyebrow">Featured quest</p>
            {featuredQuest.mode === 'permanent' ? (
              <span className="quest-board__permanent">Permanent</span>
            ) : null}
          </div>
          <h2 id="quest-board-title">{featuredQuest.title}</h2>
          {featuredQuest.summary ? (
            <p className="quest-board__summary">{featuredQuest.summary}</p>
          ) : null}
        </div>

        <div className="quest-board__header-meta">
          <div className="quest-board__progress">
            <span>Quest progress</span>
            <strong>{completedObjectives}/{objectiveCount}</strong>
            <small>objectives complete</small>
          </div>
          {session.authenticated && !holdfastOnly ? (
            <a className="quest-board__all-link" href={guildPath('/quests')}>
              View all quests
              <span aria-hidden="true">→</span>
            </a>
          ) : null}
        </div>

        <div className="quest-board__insignia" aria-hidden="true">
          <span>♜</span>
        </div>
      </header>

      <div className="quest-board__columns" aria-hidden="true">
        <span />
        <span>Objective</span>
        <span>Priority</span>
        <span>Assigned</span>
        <span>Reward</span>
      </div>

      <div className="quest-board__objectives">
        {featuredQuest.objectives.map((objective, index) => {
          const priority = priorityOf(objective)
          const assignments = objective.assignments ?? []
          const visibleAssignmentLimit =
            assignments.length > MAX_VISIBLE_ASSIGNMENTS
              ? MAX_VISIBLE_ASSIGNMENTS - 1
              : MAX_VISIBLE_ASSIGNMENTS
          const visibleAssignments = assignments.slice(
            0,
            visibleAssignmentLimit,
          )
          const hiddenAssignmentCount = Math.max(
            0,
            assignments.length - visibleAssignments.length,
          )

          return (
            <article
              className={`quest-board__objective${
                objective.completed ? ' quest-board__objective--complete' : ''
              }`}
              key={objective.id || objective.title}
            >
              <div className="quest-board__objective-number" aria-hidden="true">
                {toRoman(index + 1)}
              </div>

              <div className="quest-board__objective-copy">
                <h3 title={objective.title}>{objective.title}</h3>
                {objective.description ? (
                  <p title={objective.description}>{objective.description}</p>
                ) : null}
                {objective.need ? (
                  <p className="quest-board__need" title={objective.need}>
                    <span>Need</span>
                    {objective.need}
                  </p>
                ) : null}
              </div>

              <div
                className="quest-board__objective-priority"
                aria-label={`Priority: ${priority}`}
              >
                <span
                  className={`quest-board__priority quest-board__priority--${priority.toLowerCase()}`}
                >
                  {priority}
                </span>
              </div>

              <div
                className="quest-board__coverage"
                aria-label={`${assignments.length} assigned member${
                  assignments.length === 1 ? '' : 's'
                }`}
              >
                <div className="quest-board__assignment-row">
                  {assignments.length ? (
                    <>
                      {visibleAssignments.map((assignment, assignmentIndex) => (
                        <Assignment
                          assignment={assignment}
                          objectiveTitle={objective.title}
                          onSelfClick={
                            assignment.isSelf && !objective.completed
                              ? () =>
                                  signup.requestLeave(featuredQuest, objective)
                              : undefined
                          }
                          key={`${objective.id || objective.title}-${
                            assignment.name
                          }-${assignmentIndex}`}
                        />
                      ))}
                      {hiddenAssignmentCount ? (
                        <span
                          className="quest-board__assignment-overflow"
                          title={assignments
                            .slice(MAX_VISIBLE_ASSIGNMENTS)
                            .map((assignment) => assignment.name)
                            .join(' · ')}
                        >
                          +{hiddenAssignmentCount}
                        </span>
                      ) : null}
                    </>
                  ) : null}
                  {!objective.completed ? (
                    <SignupSlot
                      objectiveTitle={objective.title}
                      onClick={() =>
                        signup.requestSignup(featuredQuest, objective)
                      }
                    />
                  ) : null}
                </div>
              </div>

              <Reward
                reward={objective.reward}
                approval={objective.rewardApproval}
              />
            </article>
          )
        })}
      </div>

    </section>
    {signup.modal}
    </>
  )
}

export default QuestBoard
