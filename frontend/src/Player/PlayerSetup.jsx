import { dashboardHref, relativeTime, setupSteps, syncStatusCopy } from './playerModel.js'
import { Panel, Stat } from './ui.jsx'

export function SyncCallout({ sync }) {
  const copy = syncStatusCopy(sync)
  return (
    <div className={`gw-callout gw-callout--${copy.tone}`} role="status">
      <div>
        <strong>{copy.title}</strong>
        {copy.body ? <p>{copy.body}</p> : null}
      </div>
      {copy.action ? <a className="gw-btn gw-btn--sm" href={copy.action.href}>{copy.action.label}</a> : null}
    </div>
  )
}

// Shown until the first character arrives: what to do next, from what the
// website has actually received. The community data below it works already.
export function SetupChecklist({ sync }) {
  const steps = setupSteps(sync)
  const done = steps.filter((step) => step.done).length
  return (
    <Panel
      className="gw-setup"
      id="player-setup"
      title="Three steps to your first sync."
      description="Guildweaver runs beside WoW on your computer. It installs the addon and uploads what the addon saves."
      actions={<span className="gw-tag">{done} of {steps.length} done</span>}
    >
      <ol className="gw-setup__steps">
        {steps.map((step, index) => (
          <li key={step.id} className={step.done ? 'is-done' : undefined}>
            <span className="gw-setup__marker" aria-hidden="true">{step.done ? '✓' : index + 1}</span>
            <div>
              <strong>{step.label}</strong>
              <span className="visually-hidden">{step.done ? ' (done)' : ' (to do)'}</span>
              {step.id === 'install' ? <p><a href={`${dashboardHref('sync')}#install`}>Download Guildweaver</a> for Windows, macOS or Linux and open the installer.</p> : null}
              {step.id === 'connect' ? <p>Open Guildweaver. It shows a code and opens this site; sign in with Discord and approve this computer.</p> : null}
              {step.id === 'sync' ? <p>Play, then <kbd>/reload</kbd> or log out. WoW writes addon data only then, so uploads arrive at those moments.</p> : null}
            </div>
          </li>
        ))}
      </ol>
    </Panel>
  )
}

export function SyncSummary({ data }) {
  const lastSync = data.sync?.lastUploadAt || data.sync?.lastCharacterAt
  return (
    <section className="gw-stats gw-stats--3" aria-label="Your summary">
      <Stat label="Last upload" icon="guildweaver" value={<span className="gw-stat__time">{relativeTime(lastSync)}</span>} foot={lastSync ? new Date(lastSync).toLocaleString() : 'Nothing received yet'} />
      <Stat label="Characters" icon="characters" value={data.characters?.length || 0} foot={<a href={dashboardHref('characters')}>View characters</a>} />
      <Stat label="Computers" icon="guildweaver" value={data.sync?.connectedDevices || 0} foot={<a href="#player-devices">Manage computers</a>} />
    </section>
  )
}
