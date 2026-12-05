import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '../Api/apiClient.js'
import PageShell from '../PageShell/PageShell.jsx'
import { useSession } from '../Auth/sessionContext.js'
import GuildweaverConsole from './GuildweaverConsole.jsx'
import { collectionText } from '../Market/marketFormat.js'
import '../Player/PlayerApp.css'
import './Admin.css'
import './GuildweaverOperations.css'

const INGESTION_API = '/api/admin/guildweaver/ingestion'
const SOURCES = [
  { key: 'blizzard', source: 'official_api', name: 'Blizzard API', example: 'api:us:house-501' },
  { key: 'addon', source: 'addon_scan', name: 'Player auction scans', example: 'game:us:live-realm:alliance' },
]

// The editable form of saved controls: market lists as one key per line.
function draftFrom(controls) {
  return {
    blizzard: controls.blizzard,
    addon: controls.addon,
    killSwitch: controls.killSwitch === true,
    rollout: Object.fromEntries(SOURCES.map(({ key }) => [key, {
      markets: (controls.rollout?.[key]?.markets || []).join('\n'),
      percent: String(controls.rollout?.[key]?.percent ?? 0),
    }])),
  }
}

function requestFrom(draft) {
  return {
    blizzard: draft.blizzard,
    addon: draft.addon,
    killSwitch: draft.killSwitch,
    rollout: Object.fromEntries(SOURCES.map(({ key }) => [key, {
      markets: draft.rollout[key].markets.split(/\s+/).map((entry) => entry.trim()).filter(Boolean),
      percent: Number(draft.rollout[key].percent),
    }])),
  }
}

const STORAGE_ALERTS = {
  disk_70: 'Disk usage reached 70%.',
  disk_85: 'Disk usage reached 85%.',
  disk_95: 'Disk usage reached 95%.',
  rapid_growth: 'Disk usage is growing faster than usual.',
  full_within_14_days: 'At the current rate, the disk may fill within 14 days.',
}

const gib = (bytes) => Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : 'Unknown'
const formatDateTime = (value) => new Date(value).toLocaleString()

function Report({ title, report, children }) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)

  const load = useCallback(async () => {
    setBusy(true)
    try {
      setData(await apiJson(`/api/admin/storage/${report}`, { attempts: 1 }))
      setError(false)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }, [report])

  useEffect(() => { load() }, [load])

  return (
    <section className="admin-ingestion gw-glass" aria-label={title}>
      <header className="admin-ingestion__header">
        <h2>{title}</h2>
        <button type="button" className="ops-button gw-tactile" disabled={busy} onClick={load}>Refresh</button>
      </header>
      {error ? <p role="alert">Report unavailable. Refresh to try again.</p>
        : data ? children(data) : <p role="status">Loading report…</p>}
    </section>
  )
}

function StorageOverview() {
  return (
    <div className="ops-overview" id="storage-backups">
      <Report title="Production storage" report="health">
        {(health) => (
          <>
            <dl className="ops-metrics">
              <div><dt>Status</dt><dd data-tone={health.status}>{{ ok: 'Healthy', warning: 'Warning', critical: 'Critical' }[health.status] || 'Unknown'}</dd></div>
              <div><dt>Disk used</dt><dd>{Number.isFinite(health.disk?.usedPct) ? `${health.disk.usedPct}%` : 'Unknown'}</dd></div>
              <div><dt>Free space</dt><dd>{gib(health.disk?.freeBytes)}</dd></div>
              <div><dt>Estimated time until full</dt><dd>{Number.isFinite(health.daysUntilFull) ? `${health.daysUntilFull} days` : 'No estimate'}</dd></div>
            </dl>
            {health.alerts?.length > 0 && (
              <ul className="ops-alerts">
                {health.alerts.map((alert) => <li key={alert}>{STORAGE_ALERTS[alert] || alert}</li>)}
              </ul>
            )}
          </>
        )}
      </Report>
      <Report title="Backups" report="backups">
        {({ offsite, startup }) => (
          <>
            <dl className="ops-metrics">
              <div>
                <dt>Off-site backup</dt>
                <dd data-tone={offsite?.enabled ? (offsite.healthy ? 'ok' : 'warning') : undefined}>
                  {offsite?.enabled === false ? 'Disabled' : offsite?.healthy ? 'Verified within 24 hours' : offsite?.enabled ? 'No recent verification' : 'Unknown'}
                </dd>
              </div>
              <div>
                <dt>Last verified</dt>
                <dd>{offsite?.lastVerifiedAt ? formatDateTime(offsite.lastVerifiedAt) : 'Unavailable'}</dd>
              </div>
              <div><dt>Local startup snapshots</dt><dd>{startup?.count ?? 'Unknown'}</dd></div>
            </dl>
            <p>For Auction House exports and replicas, see <a href="#market-archives">market archives</a>.</p>
          </>
        )}
      </Report>
    </div>
  )
}

function IngestionControls() {
  const [saved, setSaved] = useState(null)
  const [draft, setDraft] = useState(null)
  const [configured, setConfigured] = useState(false)
  const [collection, setCollection] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function load() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const data = await apiJson(INGESTION_API)
      setSaved(data.controls)
      setDraft(draftFrom(data.controls))
      setConfigured(data.blizzardConfigured)
      setCollection(data.collection || null)
    } catch {
      setError('Could not load ingestion controls. No changes have been made.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  async function save(next) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const data = await apiJson(INGESTION_API, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      })
      setSaved(data.controls)
      setDraft(draftFrom(data.controls))
      setConfigured(data.blizzardConfigured)
      setCollection(data.collection || null)
      setNotice('Collection settings saved. They apply to the next upload and poll.')
    } catch {
      setError('Save could not be confirmed. Refresh before retrying and check market keys and coverage percentages.')
    } finally {
      setBusy(false)
    }
  }

  const dirty = draft && saved && JSON.stringify(requestFrom(draft)) !== JSON.stringify(requestFrom(draftFrom(saved)))
  const setRollout = (key, field, value) => setDraft({ ...draft, rollout: { ...draft.rollout, [key]: { ...draft.rollout[key], [field]: value } } })

  return (
    <section id="auction-collection" className="admin-ingestion gw-glass" aria-labelledby="auction-collection-heading">
      <header className="admin-ingestion__header">
        <div>
          <h2 id="auction-collection-heading">Auction House collection</h2>
          <p>Pause or resume new Auction House data. Existing prices and history stay available.</p>
        </div>
        <button type="button" className="ops-button gw-tactile" onClick={load} disabled={busy}>Refresh</button>
      </header>
      {error && <p role="alert" className="gw-admin-error">{error}</p>}
      {draft ? (
        <>
          {saved.killSwitch && <p className="ops-alerts" role="status">Emergency stop is active. Clear it under Emergency controls to resume eligible sources.</p>}
          <div className="admin-ingestion__sources">
            {SOURCES.map(({ key, source, name, example }) => {
              const status = collectionText(collection?.sources?.[source])
              return (
                <div key={key} className="admin-ingestion__source">
                  <label className="ops-toggle">
                    <strong>{name}</strong>
                    <input className="gw-toggle" type="checkbox" checked={draft[key]} disabled={busy} onChange={(event) => setDraft({ ...draft, [key]: event.target.checked })} aria-label={`${name} enabled`} />
                  </label>
                  <small>{saved[key] ? 'Enabled' : 'Paused'} in saved settings · {status?.text || 'Collection status unknown'}</small>
                  {key === 'blizzard' && !configured && <small>Blizzard API credentials are missing.</small>}
                  <details className="ops-details">
                    <summary>Market coverage</summary>
                    <label>
                      <span>Market keys, one per line</span>
                      <textarea className="gw-recessed" rows={3} placeholder={example} value={draft.rollout[key].markets} disabled={busy} onChange={(event) => setRollout(key, 'markets', event.target.value)} />
                    </label>
                    <label>
                      <span>Percentage of remaining markets (0–100)</span>
                      <input className="gw-recessed" type="number" min="0" max="100" step="1" value={draft.rollout[key].percent} disabled={busy} onChange={(event) => setRollout(key, 'percent', event.target.value)} />
                    </label>
                  </details>
                </div>
              )
            })}
          </div>
          <details className="ops-details">
            <summary>Emergency controls</summary>
            <p>An emergency stop overrides both sources and keeps their saved settings. A snapshot already being written may finish. Client queues are limited, so older scans may be dropped during a pause.</p>
            <label className="ops-toggle">
              <strong>Emergency stop {draft.killSwitch ? 'on' : 'off'}</strong>
              <input className="gw-toggle" type="checkbox" checked={draft.killSwitch} disabled={busy} onChange={(event) => setDraft({ ...draft, killSwitch: event.target.checked })} aria-label="Emergency stop" />
            </label>
            <div className="admin-ingestion__actions">
              <button type="button" className="ops-button ops-button--danger gw-tactile" disabled={busy || saved.killSwitch} onClick={() => save({ ...requestFrom(draftFrom(saved)), killSwitch: true })}>Stop all collection now</button>
            </div>
          </details>
          <div className="admin-ingestion__actions">
            <button type="button" className="ops-button ops-button--primary gw-tactile" disabled={busy || !dirty} onClick={() => save(requestFrom(draft))}>Save changes</button>
            <button type="button" className="ops-button gw-tactile" disabled={busy || (!saved.blizzard && !saved.addon && !dirty)} onClick={() => save({ blizzard: false, addon: false })}>Pause both sources now</button>
            <span role="status">{dirty ? 'Unsaved changes' : notice || (saved.updatedAt ? 'Last saved ' + formatDateTime(saved.updatedAt) : 'Initial defaults')}</span>
          </div>
        </>
      ) : !error ? <p role="status">Loading collection settings…</p> : null}
    </section>
  )
}

function ArchiveDevices() {
  const [hold, setHold] = useState(undefined)
  const [devices, setDevices] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function load() {
    setBusy(true)
    setError('')
    try {
      const result = await apiJson('/api/admin/guildweaver/archive/devices')
      setDevices(result.devices)
      setHold((await apiJson('/api/admin/guildweaver/archive/hold')).hold)
    } catch {
      setError('Could not load archive devices.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { load() }, [])

  async function change(device) {
    setBusy(true)
    setError('')
    try {
      const result = await apiJson('/api/admin/guildweaver/archive/devices/' + encodeURIComponent(device.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !device.archiveEnabled }),
      })
      setDevices((current) => current.map((entry) => entry.id === result.device.id ? { ...entry, ...result.device } : entry))
    } catch {
      setError('Change could not be confirmed. Refresh to verify.')
    } finally {
      setBusy(false)
    }
  }

  async function changeHold(enabled) {
    setBusy(true)
    setError('')
    try {
      const result = await apiJson('/api/admin/guildweaver/archive/hold', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
      })
      setHold(result.hold)
    } catch {
      setError('Archive hold could not be changed. Pause and save both ingestion sources first; retry once current market work finishes.')
    } finally { setBusy(false) }
  }

  return (
    <section className="admin-ingestion gw-glass" aria-label="Manual archive exports">
      <header className="admin-ingestion__header">
        <div>
          <h3>Manual exports</h3>
          <p>Allow a paired computer to export Auction House history with the archive command.</p>
        </div>
        <button type="button" className="ops-button gw-tactile" disabled={busy} onClick={load}>Refresh</button>
      </header>
      {error && <p role="alert" className="gw-admin-error">{error}</p>}
      {!devices ? !error && <p role="status">Loading devices…</p> : devices.length === 0 ? <p>Pair a bridge with your administrator account to get started.</p> : (
        <div className="admin-ingestion__sources">
          {devices.map((device) => (
            <label className="admin-ingestion__source ops-device ops-toggle" key={device.id}>
              <span>
                <strong>{device.name}</strong>
                <small>Device ID: {device.id}</small>
                <small>Last contact: {device.lastSeenAt ? formatDateTime(device.lastSeenAt) : 'Never'}</small>
                <small>{device.archiveEnabled ? 'Manual archive access enabled' : 'Archive access disabled'}</small>
              </span>
              <input className="gw-toggle" type="checkbox" aria-label={'Archive access for ' + device.name} checked={device.archiveEnabled} disabled={busy} onChange={() => change(device)} />
            </label>
          ))}
        </div>
      )}
      <div className="ops-hold">
        <h4>Archive hold</h4>
        <p>{hold === undefined ? (error ? 'Hold status unavailable.' : 'Loading hold status…') : hold ? 'Active. Scheduled retention is paused until you release the hold. Verify the local export first.' : 'Inactive. Pause both sources before starting a hold to protect history during export.'}</p>
        {hold && <p><strong>Hold ID:</strong> <code>{hold.id}</code></p>}
        <button type="button" className="ops-button gw-tactile" disabled={busy || hold === undefined} onClick={() => changeHold(!hold)}>{hold ? 'Release archive hold' : 'Start archive hold'}</button>
      </div>
    </section>
  )
}

// gw-archive/2 research replicas: any paired device, granted per device.
function ResearchReplicas() {
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function load() {
    setBusy(true)
    setError('')
    try {
      setState(await apiJson('/api/admin/guildweaver/archive/replicas'))
    } catch {
      setError('Could not load research replicas.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { load() }, [])

  async function change(device) {
    setBusy(true)
    setError('')
    try {
      await apiJson('/api/admin/guildweaver/archive/replicas/' + encodeURIComponent(device.id), device.replica
        ? { method: 'DELETE' }
        : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ required: true }) })
      setState(await apiJson('/api/admin/guildweaver/archive/replicas'))
    } catch {
      setError('Change could not be confirmed. Refresh to verify.')
    } finally {
      setBusy(false)
    }
  }

  const protection = state?.protection
  return (
    <section className="admin-ingestion gw-glass" aria-label="Research replicas">
      <header className="admin-ingestion__header">
        <div>
          <h3>Research replicas</h3>
          <p>Grant paired computers access to keep a copy of the complete Auction House history.</p>
        </div>
        <button type="button" className="ops-button gw-tactile" disabled={busy} onClick={load}>Refresh</button>
      </header>
      {error && <p role="alert" className="gw-admin-error">{error}</p>}
      {protection && <p>{protection.requiredCount} required replicas configured. Retention needs at least {protection.quorum}.{!protection.quorumReady && ' Automatic pruning is blocked.'}</p>}
      {!state ? !error && <p role="status">Loading devices…</p> : state.devices.length === 0 ? <p>No paired devices.</p> : (
        <div className="admin-ingestion__sources">
          {state.devices.map((device) => (
            <label className="admin-ingestion__source ops-device ops-toggle" key={device.id}>
              <span>
                <strong>{device.name}</strong>
                <small>Device ID: {device.id} · member {device.memberId}</small>
                <small>{device.replica ? `Replica slot ${device.replica.slot}${device.replica.required ? ', required' : ''}` : 'Not a research replica'}</small>
              </span>
              <input className="gw-toggle" type="checkbox" aria-label={'Research replica permission for ' + device.name} checked={Boolean(device.replica)} disabled={busy} onChange={() => change(device)} />
            </label>
          ))}
        </div>
      )}
    </section>
  )
}

function Gate({ session }) {
  if (session.status === 'loading') {
    return <PageShell eyebrow="Guildweaver Admin" title="Checking credentials" intro="Verifying administrative access." centered className="admin-page admin-page--gate" />
  }

  if (session.status === 'error') {
    return (
      <PageShell eyebrow="Guildweaver Admin" title="Backend unavailable" intro="Holdfast could not verify your session." centered className="admin-page admin-page--gate">
        <div className="admin-auth"><button className="admin-auth__primary" type="button" onClick={() => session.refresh()}>Retry connection</button></div>
      </PageShell>
    )
  }

  if (!session.authenticated) {
    return (
      <PageShell eyebrow="Guildweaver Admin" title="Sign in with Discord" intro="Administrative access is required to use the Guildweaver console." centered className="admin-page admin-page--gate">
        <div className="admin-auth"><button className="admin-auth__primary" type="button" onClick={() => session.signIn()}>Continue with Discord</button></div>
      </PageShell>
    )
  }

  return <PageShell eyebrow="Guildweaver Admin" title="No admin access" intro="This account does not have website administration access." centered className="admin-page admin-page--gate" />
}

export default function GuildweaverAdmin() {
  const session = useSession()
  const canView = session.authenticated && session.hasPermission('site.admin')

  if (!canView) return <Gate session={session} />

  return (
    <PageShell
      eyebrow="Guildweaver Admin"
      title="Sync Console"
      intro="Check backups and disk space, manage Auction House collection, and inspect synced data."
      className="guildweaver-ops gw-embed"
    >
      <nav className="ops-nav" aria-label="Console sections">
        <a href="#storage-backups">Storage &amp; backups</a>
        <a href="#auction-collection">Auction House collection</a>
        <a href="#market-archives">Market archives</a>
        <a href="#telemetry">Telemetry</a>
      </nav>
      <StorageOverview />
      <IngestionControls />
      <section id="market-archives" aria-labelledby="market-archives-heading">
        <h2 id="market-archives-heading">Market archives</h2>
        <div className="ops-overview">
          <ArchiveDevices />
          <ResearchReplicas />
        </div>
      </section>
      <section id="telemetry" aria-labelledby="telemetry-heading">
        <h2 id="telemetry-heading">Telemetry inspector</h2>
        <GuildweaverConsole />
      </section>
      <nav className="ops-nav" aria-label="Other admin tools">
        <a href="/admin">Guild audit</a>
        <a href="/admin/dungeons">Dungeon content</a>
      </nav>
    </PageShell>
  )
}
