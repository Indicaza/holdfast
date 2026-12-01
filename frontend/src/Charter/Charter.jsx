import { useState } from 'react'
import Button from '../DesignSystem/Button.jsx'
import { useGuildHref } from '../Guild/guildContext.js'
import PageShell from '../PageShell/PageShell.jsx'
import PublicJoinCallout from '../PublicJoinCallout/PublicJoinCallout.jsx'
import heroSigil from '../assets/06.png'
import closingSigil from '../assets/02.png'
import './Charter.css'

// Each shield carries one charge, drawn on a 48 by 56 field.
const CHARGES = {
  // A keep with its gate open.
  return: <path d="M14 39V17h4v4h4v-4h4v4h4v-4h4v22h-6v-7a4 4 0 0 0-8 0v7zM14 25h20" />,
  // A lit torch, to be passed on.
  service: <path d="M24 12c5 5 6 8 4 11a5 5 0 0 1-8 0c-2-3 0-5 2-7 0 2 1 3 2 3 1-2 1-4 0-7zM18 28h12l-3 5h-6zM22 33l1 11h2l1-11" />,
  // A sword, point up.
  excellence: <path d="M24 10l3 5v17h-6V15zM24 16v16M15 32h18M24 32v8M22 42a2 2 0 1 0 4 0 2 2 0 1 0-4 0" />,
  // A rising sun.
  welcome: <path d="M12 34h24M16 34a8 8 0 0 1 16 0M24 21v-7M15 25l-4-4M33 25l4-4M17 39h14" />,
  // An ear of wheat, for plenty.
  prosperity: <path d="M24 44V20M24 20c-3-3-3-6 0-10 3 4 3 7 0 10M24 27c-5 0-7-3-7-8 5 0 7 3 7 8M24 27c5 0 7-3 7-8-5 0-7 3-7 8M24 35c-5 0-7-3-7-8 5 0 7 3 7 8M24 35c5 0 7-3 7-8-5 0-7 3-7 8" />,
  // Balanced scales.
  conduct: <path d="M24 12v28M18 40h12M14 18h20M14 18l-4 10h8zM34 18l-4 10h8zM10 28a4 4 0 0 0 8 0M30 28a4 4 0 0 0 8 0" />,
}

// The charter's six sections. Each summary introduces the original text.
const PRINCIPLES = [
  {
    id: 'return',
    title: 'Built to come back to',
    summary: 'Life gets busy. Step away without guilt, then come back to familiar faces.',
    content: () => (
      <>
        <p>
          A lot of us have spent years coming and going from World of Warcraft.
          Life gets busy. We burn out, vanish for a while, swear we are done,
          and somehow end up installing WoW again.
        </p>

        <p className="charter__callout">
          If WoW Forever gives us another twenty years in Azeroth,{' '}
          <strong>Holdfast should be something worth coming back to.</strong>
        </p>

        <p>
          That means no guilt when real life pulls you away, no system that
          depends on one person, and no dead guild because one leader burned
          out. Hand off responsibility, keep familiar faces, and come back when
          you can.
        </p>

        <p>
          Holdfast should be able to grow, shrink, sleep, wake back up, and
          still feel like Holdfast.
        </p>
      </>
    ),
  },
  {
    id: 'service',
    title: 'Leadership is service',
    summary: 'Rank reflects trust. Good leaders teach what they know and help others step forward.',
    content: (ranksHref) => (
      <>
        <p className="charter__callout">
          <strong>Rank represents trust. A billet represents responsibility.</strong>
        </p>

        <p>
          Billets are jobs the guild needs done. They change hands as people
          step forward, take breaks, or find a better fit. You can leave the
          job without losing the trust you earned.
        </p>

        <p className="charter__callout">
          <strong>
            See <a href={ranksHref}>Ranks &amp; Roles</a> for the plain version
            of how Rep, promotion, and billets work.
          </strong>
        </p>

        <p>
          We value leaders who make decisions, own the consequences, teach
          what they know, and leave others more capable than they found them.
        </p>

        <p className="charter__callout">
          <strong>A good leader creates more leaders.</strong>
        </p>
      </>
    ),
  },
  {
    id: 'excellence',
    title: 'Excellence matters',
    summary: 'Master your class, teach others, or build something useful. No title required.',
    content: () => (
      <>
        <p>
          There are many ways to be exceptional here: master your class,
          become the person people trust in a hard fight, teach what you know,
          build something useful, or make the group around you better.
        </p>

        <p className="charter__callout">
          <strong>Skill earns recognition. Service earns trust.</strong>
        </p>

        <p>
          Leadership is one form of excellence, not the only one. You do not
          need a title to matter here.
        </p>
      </>
    ),
  },
  {
    id: 'welcome',
    title: 'New players are welcome',
    summary: 'No perfect gear or impressive logs required. Come willing to learn, and we will help you get there.',
    content: () => (
      <>
        <p>
          You do not need twenty years of experience, perfect gear, or
          impressive logs to belong here.
        </p>

        <p>
          Veterans know Azeroth well, but familiarity has a cost. New players
          ask questions we stopped asking, notice things we walk past, and
          remind us why this world was exciting in the first place.
        </p>

        <p className="charter__callout">
          <strong>
            You are not showing up twenty years late. You are bringing
            something with you.
          </strong>
        </p>

        <p>
          If you want to become a better tank, raider, PvPer, crafter,
          organizer, or leader, we will help you get there. Come willing to
          learn, and when the next new player arrives, help them climb the
          same hill.
        </p>
      </>
    ),
  },
  {
    id: 'prosperity',
    title: 'Shared prosperity',
    summary: 'We put what we share to work, so a stronger guild can strengthen its members.',
    content: () => (
      <>
        <p className="charter__callout">
          <strong>
            The guild bank is not a dragon sitting on a pile of gold. It is
            working capital.
          </strong>
        </p>

        <p>
          Contribute materials, useful items, recipes, or gold when you
          reasonably can. The Quartermaster can put those resources to work
          through crafting, trade, and the Auction House instead of letting
          them sit.
        </p>

        <p>
          When members strengthen the guild, the guild should become more
          capable of strengthening its members.
        </p>
      </>
    ),
  },
  {
    id: 'conduct',
    title: 'Conduct over belief',
    summary: 'Disagree, joke around, and be yourself. What matters is how we treat one another.',
    content: () => (
      <>
        <p className="charter__callout">
          <strong>Holdfast is not an ideological community.</strong>
        </p>

        <p>
          You do not need to agree about politics, religion, culture,
          philosophy, or much of anything else. People can disagree, argue,
          joke around, and be themselves.
        </p>

        <p>
          What matters is how we treat one another. Harassment, theft, scams,
          deliberate sabotage, abuse of shared resources, and behavior that
          harms Holdfast have no place here.
        </p>

        <p>
          We would rather learn to live alongside different people than
          demand that everybody become the same.
        </p>
      </>
    ),
  },
]

const EXPECTATIONS = [
  'Bring what you can.',
  'Learn what you can.',
  'Teach what you know.',
  'Make some friends.',
]

function Principle({ principle, open, onToggle, ranksHref }) {
  const { id, title, summary, content } = principle
  const panelId = `charter-${id}`
  const summaryId = `${panelId}-summary`

  return (
    <li className={`charter__principle${open ? ' charter__principle--open' : ''}`}>
      <div className="charter__card">
        <svg className="charter__shield" viewBox="0 0 48 56" aria-hidden="true">
          <path className="charter__shield-field" d="M4 4h40v25c0 12-8 19-20 24C12 48 4 41 4 29z" />
          {CHARGES[id]}
        </svg>
        <h3>
          <button
            type="button"
            className="charter__toggle"
            aria-expanded={open}
            aria-controls={panelId}
            aria-describedby={summaryId}
            onClick={() => onToggle(id)}
          >
            {title}
          </button>
        </h3>
        <p className="charter__summary" id={summaryId}>{summary}</p>
        <span className="charter__chevron" aria-hidden="true" />
      </div>

      <div className="charter__panel" id={panelId}>
        <div className="charter__panel-clip">
          <div className="charter__prose">{content(ranksHref)}</div>
        </div>
      </div>
    </li>
  )
}

function Charter() {
  const ranksHref = useGuildHref()('/ranks')
  const [openIds, setOpenIds] = useState([])
  const allOpen = openIds.length === PRINCIPLES.length

  function togglePrinciple(id) {
    setOpenIds((ids) => (ids.includes(id) ? ids.filter((openId) => openId !== id) : [...ids, id]))
  }

  function toggleAll() {
    setOpenIds(allOpen ? [] : PRINCIPLES.map(({ id }) => id))
  }

  return (
    <PageShell title="Holdfast Charter" centered>
      <article className="charter">
        <header className="charter__hero">
          <img className="charter__sigil" src={heroSigil} alt="" width="300" height="300" />
          <h1>
            <span className="charter__label">The Holdfast Charter</span>{' '}
            <span className="charter__headline">Built to come back to.</span>
          </h1>
          <p className="charter__intro">
            Holdfast is a World of Warcraft guild for veterans and newcomers
            alike. Step away when life gets busy, come back when you can, and
            help us build something worth coming back to.
          </p>
        </header>

        <section className="charter__principles" aria-labelledby="charter-principles-title">
          <div className="charter__section-header">
            <h2 id="charter-principles-title">Our principles</h2>
            <Button variant="ghost" size="sm" className="charter__read-all" aria-expanded={allOpen} onClick={toggleAll}>
              {allOpen ? 'Close full charter' : 'Read full charter'}
            </Button>
          </div>

          <ul className="charter__grid">
            {PRINCIPLES.map((principle) => (
              <Principle
                key={principle.id}
                principle={principle}
                open={openIds.includes(principle.id)}
                onToggle={togglePrinciple}
                ranksHref={ranksHref}
              />
            ))}
          </ul>
        </section>

        <section className="charter__ask" aria-labelledby="charter-ask-title">
          <h2 id="charter-ask-title">What we ask of you</h2>

          <ul className="charter__expectations">
            {EXPECTATIONS.map((expectation) => <li key={expectation}>{expectation}</li>)}
          </ul>

          <p className="charter__parting">
            Build something useful enough that the next person does not have to
            start from zero. When your turn comes to wander away from Azeroth,
            leave behind a guild a little stronger than the one that welcomed
            you.
          </p>
        </section>

        <footer className="charter__closing">
          <img className="charter__sigil" src={closingSigil} alt="" width="300" height="300" loading="lazy" />
          <p className="charter__maxim">Leave it stronger.</p>
          <p className="charter__motto">
            <span lang="la">Servimus ut permaneat.</span>
            <em>We serve so that it may endure.</em>
          </p>
        </footer>

        <PublicJoinCallout
          title="Ready to help build it?"
          description="Meet the guild, find your place, and help us leave Azeroth a little stronger than we found it."
        />
      </article>
    </PageShell>
  )
}

export default Charter
