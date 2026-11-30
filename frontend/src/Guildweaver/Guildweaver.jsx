import { useEffect, useState } from 'react'

import { useLiveResource } from '../Live/useLiveResource.js'
import Modal from '../Modal/Modal.jsx'
import PageShell from '../PageShell/PageShell.jsx'
import GuildweaverShowcase from './GuildweaverShowcase.jsx'
import './Guildweaver.css'

const fallbackRelease = {
  channel: 'edge',
  channelLabel: 'Alpha / Edge',
  releasePage: 'https://github.com/Indicaza/guildweaver-bridge/releases/tag/edge',
  buildPipeline: 'https://github.com/Indicaza/guildweaver-bridge/actions/workflows/release.yml',
  reportIssue: 'https://github.com/Indicaza/guildweaver-bridge/issues/new/choose',
}

export default function Guildweaver({ hash = '' }) {
  const [showVerification, setShowVerification] = useState(false)
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView?.()
  }, [hash])
  // Release metadata, cached across page changes. The public GitHub edge
  // channel remains a safe fallback.
  const { data: metadata } = useLiveResource('/api/guildweaver/release')
  const release = metadata?.channel && metadata?.releasePage ? { ...fallbackRelease, ...metadata } : fallbackRelease

  return (
    <PageShell
      embedded
      intro="Guildweaver brings your WoW Forever characters and gameplay into a private dashboard. The open-source pipeline starts with a Lua addon, crosses a local Node.js bridge and ends in SQLite-backed APIs for players and market research."
      centered
      className="guildweaver-page"
    >
      <div className="guildweaver-showcase__actions">
        <a className="guildweaver-download__primary" href="/dashboard/sync#install">Get Guildweaver</a>
        <a className="guildweaver-download__secondary" href="#architecture">Explore the architecture</a>
      </div>

      <GuildweaverShowcase />

      <section className="guildweaver-download-panel" id="install">
        <p className="guildweaver-release-status"><span aria-hidden="true" />{release.channelLabel} release · Windows · macOS · Linux</p>
        <div className="guildweaver-download-panel__footer">
          <p>No guild required. Download freely, then sign in with Discord to connect your computer.</p>
          <div className="guildweaver-download-panel__links">
            <a className="guildweaver-text-button" href="/dashboard/sync#install">Open downloads in Settings &amp; Sync →</a>
            <button
              className="guildweaver-text-button"
              type="button"
              onClick={() => setShowVerification(true)}
            >
              Guildweaver is currently unsigned alpha software
            </button>
          </div>
        </div>
      </section>

      <section className="guildweaver-section">
        <div className="guildweaver-section__heading">
          <h2>Install and connect Guildweaver</h2>
        </div>

        <ol className="guildweaver-steps">
          <li>
            <span className="guildweaver-step-number">1</span>
            <div>
              <strong>Download for your platform</strong>
              <span>Open the Windows or macOS installer. On Linux, choose the package for your CPU and follow the <a href="https://github.com/Indicaza/guildweaver-bridge/blob/main/README.md#linux">manual setup instructions</a>.</span>
            </div>
          </li>
          <li>
            <span className="guildweaver-step-number">2</span>
            <div>
              <strong>Approve this computer</strong>
              <span>Sign in with Discord to connect this device. No guild registration or membership required.</span>
            </div>
          </li>
          <li>
            <span className="guildweaver-step-number">3</span>
            <div>
              <strong>Play</strong>
              <span>Play, then reload or log out of WoW to save your data for upload. View it in the dashboard.</span>
            </div>
          </li>
        </ol>
      </section>

      <nav className="guildweaver-footer-links" aria-label="Guildweaver resources">
        <a href={release.releasePage} target="_blank" rel="noreferrer">Current release ↗</a>
        <a href={release.reportIssue} target="_blank" rel="noreferrer">Report a bug ↗</a>
        <a href="/privacy">Guildweaver privacy</a>
      </nav>

      {showVerification ? (
        <Modal
          eyebrow="Verification"
          title="Trust, but verify."
          intro="Guildweaver is early software. The source, build pipeline, releases, and checksums are public."
          size="wide"
          onClose={() => setShowVerification(false)}
        >
          <div className="guildweaver-verification-modal">
            <p>
              The Windows installer is not yet code-signed and the macOS installer is not yet Apple-notarized, so your operating system may warn you before first launch.
            </p>
            <div className="guildweaver-verification-links">
              <a href={release.releasePage} target="_blank" rel="noreferrer">Current release <span>↗</span></a>
              <a href={release.buildPipeline} target="_blank" rel="noreferrer">Public build pipeline <span>↗</span></a>
              <a href="https://github.com/Indicaza/guildweaver-bridge/blob/main/README.md" target="_blank" rel="noreferrer">Installation notes <span>↗</span></a>
              <a href={release.reportIssue} target="_blank" rel="noreferrer">Report a bug <span>↗</span></a>
            </div>
            <p>Every installer and platform package publishes a matching SHA-256 checksum.</p>
          </div>
        </Modal>
      ) : null}
    </PageShell>
  )
}
