import { useEffect, useState } from 'react'
import { apiJson } from '../Api/apiClient.js'

const REPORTS = ['health', 'backups', 'archive']
const gib = (bytes) => Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : 'Unknown'

function storageSummary(health, controller) {
  if (health?.alerts?.includes('disk_95')) return { text: 'Filesystem nearly full', tone: 'critical' }
  if (controller?.gate?.state === 'paused') return { text: 'Storage protection is holding collection', tone: 'warning' }
  if (controller?.gate?.state === 'throttled') return { text: 'Storage protection is slowing collection', tone: 'warning' }
  if (health?.alerts?.some((alert) => ['disk_70', 'disk_85'].includes(alert))) return { text: 'Filesystem usage is elevated', tone: 'warning' }
  if (controller?.enabled === false) return { text: 'Automatic storage protection is off', tone: 'warning' }
  if (controller?.gate?.state === 'normal' && health) return { text: 'Storage protection allows collection', tone: 'ok' }
  return { text: 'Current storage status unavailable', tone: 'warning' }
}

export default function ConsoleStorage() {
  const [reports, setReports] = useState(null)
  const [busy, setBusy] = useState(true)

  async function load() {
    setBusy(true)
    const results = await Promise.allSettled(REPORTS.map((report) => apiJson(`/api/admin/storage/${report}`, { attempts: 1 })))
    setReports(Object.fromEntries(results.map((result, index) => [REPORTS[index], result.status === 'fulfilled' ? result.value : null])))
    setBusy(false)
  }

  useEffect(() => { load() }, [])

  const { health, backups, archive } = reports || {}
  const controller = archive?.controller
  const offsite = backups?.offsite
  const verified = offsite?.healthy === true
  const summary = storageSummary(health, controller)
  const historicalRunway = health?.daysUntilFull
  const reusable = controller?.stale === false ? controller.metrics?.reusableBytes : null

  return (
    <div className="ops-overview" id="storage-backups">
      <section className="admin-ingestion gw-glass" aria-label="Production storage">
        <header className="admin-ingestion__header">
          <h2>Production storage</h2>
          <button type="button" className="ops-button gw-tactile" disabled={busy} onClick={load}>Refresh</button>
        </header>
        {reports ? (
          <>
            <strong className="ops-state" data-tone={summary.tone}>{summary.text}</strong>
            {!health && <p role="alert">Disk readings unavailable. Refresh to try again.</p>}
            <dl className="ops-metrics">
              <div><dt>Disk used</dt><dd>{Number.isFinite(health?.disk?.usedPct) ? `${health.disk.usedPct}%` : 'Unknown'}</dd></div>
              <div><dt>Free on disk</dt><dd>{gib(health?.disk?.freeBytes)}</dd></div>
              {Number.isFinite(reusable) && reusable > 0 && <div><dt>Reusable by the database</dt><dd>{gib(reusable)}</dd></div>}
            </dl>
            {!archive && <p>Storage protection status is unavailable.</p>}
            <p>{verified ? 'An off-site backup was verified within 24 hours.' : 'Check backup verification before clearing production data.'}</p>
            {(Number.isFinite(historicalRunway) || health?.alerts?.includes('rapid_growth')) && (
              <details className="ops-details">
                <summary>Recent disk growth</summary>
                {Number.isFinite(historicalRunway) && <p>About {historicalRunway} days until full if past disk growth continues. This estimate can lag after cleanup and excludes space SQLite can reuse.</p>}
                {health?.alerts?.includes('rapid_growth') && <p>Recent samples show faster disk growth than usual.</p>}
              </details>
            )}
          </>
        ) : <p role="status">Loading storage status…</p>}
      </section>
      <section className="admin-ingestion gw-glass" aria-label="Backups">
        <header className="admin-ingestion__header">
          <h2>Backups</h2>
          <button type="button" className="ops-button gw-tactile" disabled={busy} onClick={load}>Refresh</button>
        </header>
        {reports ? backups ? (
          <>
            <strong className="ops-state" data-tone={verified ? 'ok' : 'warning'}>
              {offsite?.enabled === false ? 'Off-site backup disabled' : verified ? 'Verified within 24 hours' : offsite?.lastVerifiedAt ? 'Verification is older than 24 hours' : 'No verified off-site backup'}
            </strong>
            <dl className="ops-metrics">
              <div><dt>Last verified</dt><dd>{offsite?.lastVerifiedAt ? new Date(offsite.lastVerifiedAt).toLocaleString() : 'Unavailable'}</dd></div>
              <div><dt>Local startup snapshots</dt><dd>{backups.startup?.count ?? 'Unknown'}</dd></div>
            </dl>
            <p>For Auction House exports and replicas, see <a href="#market-archives">market archives</a>.</p>
          </>
        ) : <p role="alert">Backup report unavailable. Refresh to try again.</p> : <p role="status">Loading backup status…</p>}
      </section>
    </div>
  )
}
