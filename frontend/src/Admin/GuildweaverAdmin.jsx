import { useEffect, useState } from 'react'
import { apiJson } from '../Api/apiClient.js'
import PageShell from '../PageShell/PageShell.jsx'
import { useSession } from '../Auth/sessionContext.js'
import GuildweaverConsole from './GuildweaverConsole.jsx'
import AuctionCollectionControls from './AuctionCollectionControls.jsx'
import ConsoleStorage from './ConsoleStorage.jsx'
import '../Player/PlayerApp.css'
import './Admin.css'
import './GuildweaverOperations.css'

const formatDateTime = (value) => new Date(value).toLocaleString()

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
      <ConsoleStorage />
      <AuctionCollectionControls />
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
