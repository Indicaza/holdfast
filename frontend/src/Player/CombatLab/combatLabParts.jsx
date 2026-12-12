import { Tip } from '../ui.jsx'
import { provenanceHelp, provenanceLabel } from './combatLabModel.js'

// Where a number comes from, in one small word: Observed, Estimate, Simulated.
export function Provenance({ value, detail = '' }) {
  const help = [provenanceHelp(value), detail].filter(Boolean).join(' ')
  return (
    <Tip label={help || null}>
      <span className={`cl-prov cl-prov--${value || 'unknown'}`}>{provenanceLabel(value)}{detail ? <small>{detail}</small> : null}</span>
    </Tip>
  )
}

const CONFIDENCE_WORDS = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' }

export function ConfidenceText({ value }) {
  if (!value) return null
  return <span className={`cl-conf cl-conf--${value}`}>{CONFIDENCE_WORDS[value] || `${value} confidence`}</span>
}

export function Line({ children, tone = '' }) {
  return <p className={`cl-line${tone ? ` cl-line--${tone}` : ''}`}>{children}</p>
}
