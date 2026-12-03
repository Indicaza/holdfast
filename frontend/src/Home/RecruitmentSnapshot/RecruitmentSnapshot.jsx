import '../../Guild/guildSurfaces.css'
import { followGuildCardPointer, resetGuildCardPointer } from '../../Guild/guildCardPointer.js'
import './RecruitmentSnapshot.css'

// content: { eyebrow, title, facts } from Guild/guildHomeContent.js.
function RecruitmentSnapshot({ content }) {
  if (!content.facts.length) return null

  return (
    <section
      className="recruitment-snapshot"
      aria-labelledby="recruitment-snapshot-title"
    >
      <header className="recruitment-snapshot__header">
        <p className="recruitment-snapshot__eyebrow">{content.eyebrow}</p>
        <h2 id="recruitment-snapshot-title">
          {content.title}
        </h2>
      </header>

      <div className="recruitment-snapshot__facts">
        {content.facts.map((fact) => (
          <article
            className="recruitment-snapshot__fact holdfast-card holdfast-surface"
            key={fact.id}
            onPointerMove={followGuildCardPointer}
            onPointerLeave={resetGuildCardPointer}
          >
            <div className="recruitment-snapshot__surface holdfast-card-face">
              <span className="recruitment-snapshot__fact-label">{fact.label}</span>
              <h3>{fact.value}</h3>
              <p>{fact.detail}</p>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

export default RecruitmentSnapshot
