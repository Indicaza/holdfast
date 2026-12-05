import { useEffect, useRef, useState } from 'react'
import { apiJson } from '../Api/apiClient.js'

const INGESTION_API = '/api/admin/guildweaver/ingestion'
const POLL_MS = 15_000
const SOURCES = [
  { key: 'addon', source: 'addon_scan', name: 'Player auction scans', example: 'game:us:live-realm:alliance', timestamp: 'Last scan received' },
  { key: 'blizzard', source: 'official_api', name: 'Blizzard API', example: 'api:us:house-501', timestamp: 'Last successful data check' },
]
const STORAGE_REASONS = {
  disk_low: 'Low disk headroom',
  runway_short: 'Disk space is projected to run low',
  market_budget: 'Auction House data reached its storage limit',
  market_size_unknown: 'Auction House storage measurement is overdue',
  archive_backlog: 'Archive replication is behind',
  wal_large: 'The database write log is large',
  metrics_unavailable: 'Storage measurements are unavailable',
  controller_stale: 'Storage protection status is overdue',
  gate_unavailable: 'Storage protection status is unavailable',
}

function collectionState(status, enabled) {
  if (!status) return { text: 'Collection status unavailable', tone: 'warning' }
  if (status.reason === 'kill_switch') return { text: 'Stopped by emergency pause', tone: 'warning' }
  if (status.reason === 'rollout_empty') return { text: 'Waiting for market coverage', tone: 'warning' }
  if (status.state === 'paused_by_admin') return { text: enabled ? 'Paused by administrator' : 'Paused', tone: 'muted' }
  if (status.state === 'paused_by_archive_hold') return { text: 'Paused for archive export', tone: 'warning' }
  if (status.state === 'paused_by_storage') return { text: 'Paused by storage protection', tone: 'warning' }
  if (status.state === 'not_configured') return { text: 'Blizzard credentials missing', tone: 'warning' }
  if (status.state === 'stale') return { text: status.lastObservedAt ? 'Enabled · no recent data' : 'Enabled · waiting for first data', tone: 'warning' }
  if (status.state === 'collecting') return status.throttle < 1 && status.throttle != null
    ? { text: 'Recent data received · storage limits active', tone: 'warning' }
    : { text: 'Recent data received', tone: 'ok' }
  return { text: 'Collection status unavailable', tone: 'warning' }
}

function MarketCoverage({ source, coverage, busy, onSave }) {
  const { markets = [], percent = 0 } = coverage || {}
  const savedMarkets = markets.join('\n')
  const [keys, setKeys] = useState(savedMarkets)
  const [share, setShare] = useState(String(percent))
  const listed = markets.length === 1 ? '1 listed market' : `${markets.length} listed markets`
  const summary = percent === 100 ? 'All markets' : markets.length ? `${listed}${percent ? ` + ${percent}% of others` : ''}` : percent ? `${percent}% of markets` : 'No markets selected'
  const editedMarkets = [...new Set(keys.trim().split(/\s+/).filter(Boolean))].sort()
  const dirty = editedMarkets.join('\n') !== savedMarkets || Number(share) !== percent

  return (
    <details className="ops-details">
      <summary>Market coverage · {summary}</summary>
      <form onSubmit={(event) => {
        event.preventDefault()
        onSave({ markets: editedMarkets, percent: Number(share) })
      }}>
        <label>
          <span>Market keys, one per line</span>
          <textarea className="gw-recessed" rows={3} placeholder={source.example} value={keys} disabled={busy} onChange={(event) => setKeys(event.target.value)} />
        </label>
        <label>
          <span>Percentage of remaining markets (0–100)</span>
          <input className="gw-recessed" type="number" min="0" max="100" step="1" required value={share} disabled={busy} onChange={(event) => setShare(event.target.value)} />
        </label>
        <button type="submit" className="ops-button gw-tactile" disabled={busy || !dirty}>Save market coverage</button>
      </form>
    </details>
  )
}

export default function AuctionCollectionControls() {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [statusError, setStatusError] = useState(false)
  const [saveError, setSaveError] = useState('')
  const pendingRead = useRef(null)

  async function refresh() {
    pendingRead.current?.abort()
    const request = new AbortController()
    pendingRead.current = request
    try {
      const response = await apiJson(INGESTION_API, { signal: request.signal, attempts: 1 })
      if (request.signal.aborted) return
      setData(response)
      setStatusError(false)
    } catch {
      if (!request.signal.aborted) setStatusError(true)
    } finally {
      if (pendingRead.current === request) pendingRead.current = null
    }
  }

  useEffect(() => {
    refresh()
    return () => pendingRead.current?.abort()
  }, [])

  useEffect(() => {
    if (busy) return
    function refreshIfVisible() {
      if (document.visibilityState === 'visible' && !pendingRead.current) refresh()
    }
    const timer = window.setInterval(refreshIfVisible, POLL_MS)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [busy])

  async function save(changes) {
    pendingRead.current?.abort()
    setBusy(true)
    setSaveError('')
    const { blizzard, addon } = data.controls
    try {
      const response = await apiJson(INGESTION_API, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blizzard, addon, ...changes }),
      })
      setData(response)
      setStatusError(false)
    } catch (error) {
      if (error.code === 'invalid_ingestion_controls') {
        setSaveError('Market coverage was rejected. Check the market keys and percentage.')
      } else {
        setStatusError(true)
        setSaveError('The change could not be confirmed.')
        await refresh()
      }
    } finally {
      setBusy(false)
    }
  }

  const saved = data?.controls
  const collection = data?.collection
  const disabled = busy || statusError

  return (
    <section id="auction-collection" className="admin-ingestion gw-glass" aria-labelledby="auction-collection-heading">
      <header className="admin-ingestion__header">
        <div>
          <h2 id="auction-collection-heading">Auction House collection</h2>
          <p>Pause and resume apply immediately. Existing prices and history stay available.</p>
        </div>
        <button type="button" className="ops-button gw-tactile" onClick={refresh} disabled={busy}>Refresh</button>
      </header>
      {statusError && <p role="alert" className="gw-admin-error">Could not refresh collection status. Refresh to verify the current settings.</p>}
      {saveError && <p role="alert" className="gw-admin-error">{saveError}</p>}
      {saved ? (
        <>
          {saved.killSwitch && (
            <div className="ops-alerts ops-emergency">
              <p>Emergency pause is active for both sources.</p>
              <button type="button" className="ops-button gw-tactile" disabled={disabled} onClick={() => save({ killSwitch: false })}>Clear emergency pause</button>
            </div>
          )}
          <div className="admin-ingestion__sources">
            {SOURCES.map((source) => {
              const { key, name } = source
              const status = collection?.sources?.[source.source]
              const state = collectionState(status, saved[key])
              const action = saved[key] ? 'Pause' : 'Resume'
              const coverage = saved.rollout?.[key]
              return (
                <div key={key} className="admin-ingestion__source">
                  <div className="admin-ingestion__header">
                    <strong>{name}</strong>
                    <button type="button" className="ops-button gw-tactile" aria-label={`${action} ${name}`} disabled={disabled} onClick={() => save({ [key]: !saved[key] })}>{action}</button>
                  </div>
                  <strong className="ops-state" aria-live="polite" data-tone={statusError ? 'muted' : state.tone}>{statusError ? `Last known: ${state.text}` : state.text}</strong>
                  <small>{source.timestamp}: {status?.lastObservedAt ? new Date(status.lastObservedAt * 1000).toLocaleString() : status ? 'None yet' : 'Unknown'}</small>
                  {status?.pausedUploads?.lastAt > (status?.lastObservedAt || 0) && (
                    <small>Most recent blocked upload: {new Date(status.pausedUploads.lastAt * 1000).toLocaleString()}</small>
                  )}
                  {status?.state === 'paused_by_storage' && STORAGE_REASONS[status.reason] && <small>{STORAGE_REASONS[status.reason]}</small>}
                  {status?.reason === 'rollout_empty' && <small>Choose which markets to collect below.</small>}
                  <MarketCoverage key={JSON.stringify(coverage)} source={source} coverage={coverage} busy={disabled} onSave={(rollout) => save({ rollout: { [key]: rollout } })} />
                </div>
              )
            })}
          </div>
          <div className="admin-ingestion__actions">
            <button type="button" className="ops-button gw-tactile" disabled={disabled || (!saved.blizzard && !saved.addon)} onClick={() => save({ blizzard: false, addon: false })}>Pause both sources</button>
            <span role="status">{busy ? 'Saving…' : collection?.now ? `Status checked at ${new Date(collection.now * 1000).toLocaleTimeString()}. Refreshes every 15 seconds.` : 'Status refreshes every 15 seconds.'}</span>
          </div>
          {!saved.killSwitch && (
            <details className="ops-details">
              <summary>Emergency controls</summary>
              <p>Stops both sources and preserves their settings for when the emergency pause is cleared. Older scans may drop from client queues during a pause.</p>
              <button type="button" className="ops-button ops-button--danger gw-tactile" disabled={disabled} onClick={() => save({ killSwitch: true })}>Stop all collection now</button>
            </details>
          )}
        </>
      ) : !statusError && <p role="status">Loading collection status…</p>}
    </section>
  )
}
