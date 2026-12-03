import { guildweaverRepositories } from './downloads.js'
import './GuildweaverShowcase.css'

const website = guildweaverRepositories[0].href
const bridge = guildweaverRepositories[1].href
const addon = guildweaverRepositories[2].href

const pipeline = [
  ['In game', 'Lua addon', 'Records gear, quests, dungeon runs and Auction House scans.'],
  ['On disk', 'SavedVariables', 'WoW saves it when you reload or log out.'],
  ['Your computer', 'Node.js bridge', 'Uploads the save over HTTPS with its own device key.'],
  ['Server', 'Express API', 'Checks the device and validates every upload.'],
  ['Storage', 'SQLite', 'Keeps your data and the shared market history.'],
]

const glance = [
  ['Your characters', 'Gear, talents, bags and professions for every character, private to you.'],
  ['Dungeon planning', 'The Dungeon Journal, wishlists and gear plans for the character you pick.'],
  ['The shared world', 'World Atlas, Item Catalog and Auction House prices, built from everyone’s anonymous observations.'],
]

const privacy = [
  'No WoW password and no access to your Discord messages.',
  'Each computer gets its own revocable key; you approve it once.',
  'Your characters are visible only to you. Shared views never name players.',
]

const engineering = [
  {
    topic: 'Capture & transport',
    title: 'Sync across the game’s save boundary',
    body: 'WoW decides when addon data reaches disk. The bridge reads SavedVariables without executing Lua and remembers confirmed deliveries across runs. The same Node.js companion runs on Windows, macOS and Linux. Its gw CLI can diagnose setup and request a scoped sync from the running bridge without starting a competing writer.',
    source: ['Bridge and CLI', bridge + '/blob/main/README.md'],
  },
  {
    topic: 'Identity & privacy',
    title: 'Give the browser and bridge different credentials',
    body: 'Discord OAuth signs players into the website. The player approves a pairing code before the bridge receives a revocable bearer token. SQLite stores the token hash, and the API resolves the owning account from that token. Character dashboard reads are member-scoped. Shared market summaries and device-granted archives have separate access rules. The bridge reads supported game saves without needing a WoW password or access to Discord messages.',
    source: ['Pairing and device authentication', website + '/blob/main/backend/src/Character/guildweaverDeviceRepository.js'],
  },
  {
    topic: 'Idempotency & backpressure',
    title: 'Retry without duplicating events or rolling back state',
    body: 'Transient upload failures are retried with the same idempotency key. Character projections keep the newest valid section, so late or partial captures cannot erase good data. Archive exports use a bounded queue and retry with jitter. The market intake can throttle or pause under storage pressure. When it returns HTTP 423 for an Auction House scan, the bridge holds that scan for reconciliation while other telemetry continues.',
    source: ['Telemetry ingest and scan admission', website + '/blob/main/backend/src/Character/telemetryRouter.js'],
  },
  {
    topic: 'Archival & replication',
    title: 'Make archive receipts prove which revision survived',
    body: 'Late observations can change a rollup after it was copied. SQLite keeps the current market view online while the ledger tracks historical revisions and seals gzip batches by market and source. Opt-in research replicas check SHA-256 hashes and sequence continuity, commit files to disk and then acknowledge. Retention requires receipts from every required replica for the exact revision eligible for pruning.',
    source: ['Archive protocol', website + '/blob/main/docs/ARCHIVE_PROTOCOL.md'],
  },
  {
    topic: 'Builds, migrations & deployment',
    title: 'Exercise the same upgrade path before release',
    body: 'Versioned SQLite migrations track what has already run and apply each pending version in a transaction. GitHub Actions exercises historical upgrades and backup restore, browser journeys and the production Docker image. The Render blueprint waits for CI before deploying main. Separate release workflows package the addon and publish bridge artifacts with SHA-256 checksums.',
    source: ['Release guardrails', website + '/blob/main/docs/RELEASE_GUARDRAILS.md'],
  },
]

function SourceLink({ href, children }) {
  return <a className="guildweaver-showcase__link" href={href} target="_blank" rel="noreferrer">{children}<span aria-hidden="true"> ↗</span></a>
}

const exportTotals = [
  ['90', 'datasets'],
  ['6,463', 'export pages'],
  ['12,269,271', 'rows'],
  ['176.5 MiB', 'compressed'],
]

function ArchiveEvidence() {
  return (
    <section className="guildweaver-section guildweaver-showcase" aria-labelledby="guildweaver-evidence-title">
      <div className="guildweaver-section__heading">
        <h2 id="guildweaver-evidence-title">Auction House archive in numbers</h2>
        <span>Verified legacy export from November 26, 2026. The CLI checked the downloaded pages, cursor chains and completeness.</span>
      </div>
      <dl className="guildweaver-showcase__stats">
        {exportTotals.map(([value, label]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="guildweaver-showcase__status">
        <strong>Production verification pending.</strong> The automated replica lifecycle and archive-gated retention are implemented. Live replica operation, sustained ingestion and retention on the production dataset still need verification.
      </p>
    </section>
  )
}

function Pipeline() {
  return (
    <figure className="guildweaver-pipeline" aria-labelledby="guildweaver-pipeline-caption">
      <figcaption id="guildweaver-pipeline-caption">
        <strong>From game client to dashboard and archive</strong>
        <span>You sign in with Discord; your computer gets its own key.</span>
      </figcaption>
      <ol className="guildweaver-pipeline__stages" role="list">
        {pipeline.map(([boundary, title, body]) => (
          <li className="guildweaver-pipeline__stage" key={title}>
            <div className="guildweaver-pipeline__node">
              <span className="guildweaver-showcase__label">{boundary}</span>
              <strong>{title}</strong>
              <p>{body}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="guildweaver-pipeline__junction"><span>From SQLite</span></div>
      <ul className="guildweaver-pipeline__outputs" role="list">
        <li className="guildweaver-pipeline__node">
          <span className="guildweaver-showcase__label">Website reads</span>
          <strong>Dashboard &amp; market views</strong>
          <p>Your private character pages and the shared market views.</p>
        </li>
        <li className="guildweaver-pipeline__node">
          <span className="guildweaver-showcase__label">Auction House history</span>
          <strong>Archive ledger <span aria-hidden="true">→</span> research replicas</strong>
          <p>Verified copies of the price history, kept by research replicas.</p>
        </li>
      </ul>
    </figure>
  )
}

// The short version first; the engineering detail is one click away.
export function GuildweaverGlance() {
  return (
    <section className="guildweaver-section guildweaver-showcase" aria-labelledby="guildweaver-glance-title">
      <div className="guildweaver-section__heading">
        <h2 id="guildweaver-glance-title">What you get</h2>
      </div>
      <ul className="guildweaver-glance" role="list">
        {glance.map(([title, body]) => (
          <li key={title}>
            <strong>{title}</strong>
            <p>{body}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function GuildweaverPrivacy() {
  return (
    <section className="guildweaver-section guildweaver-showcase" aria-labelledby="guildweaver-privacy-title">
      <div className="guildweaver-section__heading">
        <h2 id="guildweaver-privacy-title">Privacy in brief</h2>
      </div>
      <ul className="guildweaver-privacy" role="list">
        {privacy.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </section>
  )
}

export default function GuildweaverShowcase() {
  return (
    <>
      <section className="guildweaver-section guildweaver-showcase" id="architecture" aria-labelledby="guildweaver-architecture-title">
        <div className="guildweaver-section__heading">
          <h2 id="guildweaver-architecture-title">How Guildweaver works</h2>
        </div>
        <Pipeline />
      </section>

      <details className="guildweaver-section guildweaver-showcase guildweaver-deep-dive">
        <summary>
          <strong>Engineering deep dive</strong>
          <span>Archive numbers, design decisions and source code</span>
        </summary>

        <ArchiveEvidence />

        <section className="guildweaver-showcase" aria-labelledby="guildweaver-decisions-title">
          <div className="guildweaver-section__heading">
            <h2 id="guildweaver-decisions-title">Engineering decisions</h2>
          </div>
          <div className="guildweaver-showcase__decisions">
            {engineering.map(({ topic, title, body, source }) => (
              <article className="guildweaver-showcase__decision" key={topic}>
                <p className="guildweaver-showcase__label">{topic}</p>
                <div>
                  <h3>{title}</h3>
                  <p>{body}</p>
                  <SourceLink href={source[1]}>{source[0]}</SourceLink>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="guildweaver-showcase" aria-labelledby="guildweaver-source-title">
          <div className="guildweaver-section__heading">
            <h2 id="guildweaver-source-title">Read the source</h2>
          </div>
          <div className="guildweaver-showcase__repositories">
            <SourceLink href={addon}>Lua addon</SourceLink>
            <SourceLink href={bridge}>Node.js bridge and CLI</SourceLink>
            <SourceLink href={website}>Website and Express API</SourceLink>
          </div>
        </section>
      </details>
    </>
  )
}
