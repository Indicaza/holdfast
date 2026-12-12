import { useEffect, useState } from 'react'

import { apiJson } from '../../Api/apiClient.js'
import { Panel } from '../ui.jsx'
import {
  ENGINE_INSTALL,
  WOWSIMS_URL,
  apiErrorMessage,
  bridgeHint,
  formatNumber,
  isOpenJob,
  metricRows,
  pollDelay,
  simStatusLabel,
  simulationSupport,
} from './combatLabModel.js'
import { ConfidenceText, Line, Provenance } from './combatLabParts.jsx'
import { API, characterApi, useCombatLabPost } from './combatLabApi.js'

const STORAGE_PREFIX = 'guildweaver:combat-sim:'
const PRESETS = { single_target: 'Single target', cleave: 'Two targets', aoe: 'Many targets', tanking_boss: 'Tanking a boss' }
const BUFFS = { solo: 'no group buffs', party: 'party buffs', raid: 'raid buffs' }

function rememberedJob(characterId) {
  try {
    return globalThis.sessionStorage?.getItem(`${STORAGE_PREFIX}${characterId}`) || ''
  } catch {
    return ''
  }
}

function rememberJob(characterId, jobId) {
  try {
    if (jobId) globalThis.sessionStorage?.setItem(`${STORAGE_PREFIX}${characterId}`, jobId)
    else globalThis.sessionStorage?.removeItem(`${STORAGE_PREFIX}${characterId}`)
  } catch {
    // Coming back to a running simulation is a convenience.
  }
}

// `code` in server and model text, shown as code.
function WithCode({ text }) {
  return String(text).split('`').map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))
}

function Attribution() {
  return <p className="cl-attribution">Simulation by <a className="gw-link" href={WOWSIMS_URL} target="_blank" rel="noreferrer">wowsims</a></p>
}

// One simulation of the character's current gear, queued here and run by
// the player's own Guildweaver Bridge; the status is polled as often as the
// server's pollAfterMs allows. The last job is remembered for the session.
export default function CombatSimulation({ character }) {
  const support = simulationSupport(character)
  const [job, setJob] = useState(null)
  const [request, setRequest] = useState({ status: 'idle', message: '' })
  const post = useCombatLabPost()

  // The job this browser last started for the character, if any.
  useEffect(() => {
    const jobId = support.supported ? rememberedJob(character.id) : ''
    if (!jobId) return undefined
    let active = true
    apiJson(`${API}/simulations/${encodeURIComponent(jobId)}`)
      .then((data) => { if (active) setJob(data) })
      .catch(() => { if (active) rememberJob(character.id, '') })
    return () => { active = false }
  }, [character.id, support.supported])

  // Polls an open job no sooner than the server asks.
  useEffect(() => {
    const delay = pollDelay(job)
    if (delay === null || !job?.jobId) return undefined
    let active = true
    const timer = globalThis.setTimeout(() => {
      apiJson(`${API}/simulations/${encodeURIComponent(job.jobId)}`)
        .then((data) => { if (active) setJob(data) })
        .catch(() => { if (active) setJob((current) => (current ? { ...current, pollAfterMs: Math.min(60_000, (current.pollAfterMs || 5000) * 2) } : current)) })
    }, delay)
    return () => {
      active = false
      globalThis.clearTimeout(timer)
    }
  }, [job])

  async function start() {
    setRequest({ status: 'working', message: '' })
    try {
      const data = await post(characterApi(character.id, '/simulations'), {})
      if (!data) {
        setRequest({ status: 'idle', message: '' })
        return
      }
      setJob(data)
      rememberJob(character.id, data.jobId || '')
      setRequest({ status: 'idle', message: '' })
    } catch (error) {
      setRequest({ status: 'error', message: apiErrorMessage(error, 'The simulation could not be queued.') })
    }
  }

  if (!support.supported) {
    return (
      <Panel title="Simulation" className="cl-panel">
        <Line>{support.reason}</Line>
      </Panel>
    )
  }

  const open = isOpenJob(job)
  return (
    <Panel
      title="Simulation"
      className="cl-panel"
      description="Simulates your current gear on your own PC through the Guildweaver Bridge, never on the server."
      actions={(
        <button type="button" className="gw-btn gw-btn--primary gw-btn--sm" onClick={start} disabled={open || request.status === 'working'}>
          {request.status === 'working' ? 'Queuing…' : open ? 'Simulating…' : job ? 'Simulate again' : 'Simulate current gear'}
        </button>
      )}
    >
      {request.status === 'error' ? <Line tone="warn">{request.message}</Line> : null}
      {job ? <SimulationJob job={job} /> : <Line>Not simulated yet. <WithCode text={ENGINE_INSTALL} /></Line>}
      <Attribution />
    </Panel>
  )
}

function SimulationJob({ job }) {
  const hint = bridgeHint(job)
  const rows = metricRows(job.result)
  const settings = [PRESETS[job.settings?.encounter], BUFFS[job.settings?.buffs]].filter(Boolean).join(', ')
  return (
    <div className="cl-sim gw-stack">
      <p className={`cl-sim__status cl-sim__status--${job.status}`} role="status">
        <strong>{simStatusLabel(job.status)}</strong>
        {job.status === 'queued' ? <span>Waiting for your Guildweaver Bridge, which checks for work about every 30 seconds. A job nobody picks up within 10 minutes expires.</span> : null}
        {job.status === 'claimed' || job.status === 'running' ? <span>Your Bridge is running this on your PC.</span> : null}
        {job.status === 'completed' && job.cached ? <span>Reused from an identical simulation in the last 7 days.</span> : null}
      </p>
      {hint ? <Line tone="warn"><WithCode text={hint} /></Line> : null}
      {!hint && ['failed', 'timeout', 'cancelled', 'unsupported'].includes(job.status) && job.explanation ? <Line><WithCode text={job.explanation} /></Line> : null}

      {rows.length ? (
        <>
          <table className="gw-table gw-table--compact cl-table cl-sim__table">
            <caption className="cl-caption">
              <Provenance value="simulated" detail={job.engine?.version ? `wowsims ${job.engine.version}` : ''} /> Mean ± standard deviation over {formatNumber(job.result.iterations)} iterations{settings ? `, ${settings}` : ''}.
            </caption>
            <thead><tr><th scope="col">Metric</th><th scope="col" className="gw-col-num">Mean</th><th scope="col" className="gw-col-num">± stdev</th></tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.name}>
                  <th scope="row">{row.label}</th>
                  <td className="gw-col-num"><strong>{formatNumber(row.mean, 1)}</strong></td>
                  <td className="gw-col-num cl-muted">± {formatNumber(row.stdev, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="cl-line">
            {job.result.errorPct !== null && job.result.errorPct !== undefined ? `DPS margin of error ±${formatNumber(job.result.errorPct, 2)}% (95%). ` : ''}
            <ConfidenceText value={job.result.confidence} />
          </p>
        </>
      ) : null}

      {job.caveats?.length ? (
        <section className="cl-caveats" aria-label="Not simulated">
          <h3>{job.status === 'unsupported' ? 'Why it cannot be simulated' : 'Left out of the simulation'}</h3>
          <ul>{job.caveats.map((entry, index) => <li key={`${entry.kind}-${entry.id}-${index}`}>{entry.reason}</li>)}</ul>
        </section>
      ) : null}
      {job.warnings?.length ? (
        <section className="cl-caveats" aria-label="Engine warnings">
          <h3>Engine warnings</h3>
          <ul>{job.warnings.map((text, index) => <li key={index}>{typeof text === 'string' ? text : text?.message || JSON.stringify(text)}</li>)}</ul>
        </section>
      ) : null}
    </div>
  )
}
