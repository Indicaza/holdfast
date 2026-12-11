import { useLiveResource } from '../../Live/useLiveResource.js'
import { ErrorState, Panel, SkeletonRows } from '../ui.jsx'
import { formatNumber, kindLabel, sampleText, trendText } from './combatLabModel.js'
import { ConfidenceText, Line, Provenance } from './combatLabParts.jsx'
import { characterApi } from './combatLabApi.js'

const TOPICS = ['player']

// What to do when there is nothing yet: one short paragraph, no setup wizard.
export function CombatLoggingHelp({ name, days }) {
  return (
    <div className="cl-empty">
      <Line>No fights recorded for {name}{days ? ` in the last ${days} days` : ''}.</Line>
      <p className="cl-empty__how">
        Combat Lab reads the game&apos;s own combat log, which is off by default. Turn on <strong>Record combat logs for Combat Lab</strong> in
        the Guildweaver addon&apos;s settings, or type <code>/combatlog</code> in game once. The Guildweaver Bridge reads the log on your PC and
        uploads only summaries of your own character&apos;s fights.
      </p>
    </div>
  )
}

function Rate({ rate }) {
  if (!rate || rate.p50 === null || rate.p50 === undefined) return <span className="cl-muted">—</span>
  return (
    <span className="cl-rate">
      <strong>{formatNumber(rate.p50)}</strong>
      <small>p90 {formatNumber(rate.p90)}</small>
    </span>
  )
}

export default function CombatOverview({ character }) {
  const overview = useLiveResource(characterApi(character.id, '/overview'), { topics: TOPICS })

  if (overview.status === 'loading' || overview.status === 'idle') return <SkeletonRows rows={5} label="Loading how you are doing" />
  if (overview.status !== 'ready') {
    return <ErrorState onRetry={overview.reload}>{overview.status === 'missing' ? 'Combat Lab has no data for this character.' : 'Combat Lab could not be loaded.'}</ErrorState>
  }

  const data = overview.data
  const days = data.days || 30
  if (!data.encounters) {
    return (
      <Panel title="How am I doing" className="cl-panel">
        <CombatLoggingHelp name={character.name} days={days} />
      </Panel>
    )
  }

  return (
    <>
      <Panel
        title="How am I doing"
        className="cl-panel"
        description={`Last ${days} days: ${sampleText(data.encounters, data.activeMinutes)} of combat.`}
        actions={<><Provenance value="observed" /><ConfidenceText value={data.confidence} /></>}
      >
        <dl className="cl-facts">
          <div><dt>Fights</dt><dd>{formatNumber(data.encounters)}</dd></div>
          <div><dt>In combat</dt><dd>{formatNumber(data.activeMinutes, data.activeMinutes < 10 ? 1 : 0)} min</dd></div>
          <div><dt>Deaths</dt><dd>{formatNumber(data.deaths)}{data.deathsPerHour !== null && data.deathsPerHour !== undefined ? <small> · {formatNumber(data.deathsPerHour, 1)} per hour</small> : null}</dd></div>
          <div><dt>Complete logs</dt><dd>{Math.round((data.completeRatio || 0) * 100)}%</dd></div>
        </dl>

        <div className="gw-table-wrap">
          <table className="gw-table gw-table--compact cl-table">
            <caption className="cl-caption">Per second of combat, median with the 90th percentile below. Trends are inferred.</caption>
            <thead>
              <tr>
                <th scope="col">Fights</th>
                <th scope="col">Sample</th>
                <th scope="col" className="gw-col-num">DPS</th>
                <th scope="col" className="gw-col-num">HPS</th>
                <th scope="col" className="gw-col-num">Damage taken</th>
                <th scope="col" className="gw-col-num">Deaths</th>
                <th scope="col">Trend</th>
              </tr>
            </thead>
            <tbody>
              {data.byKind.map((entry) => (
                <tr key={entry.kind}>
                  <th scope="row">{kindLabel(entry.kind)}</th>
                  <td>
                    <span className="cl-sample">{sampleText(entry.count, entry.activeMinutes)}</span>
                    <ConfidenceText value={entry.confidence} />
                  </td>
                  <td className="gw-col-num"><Rate rate={entry.dps} /></td>
                  <td className="gw-col-num"><Rate rate={entry.hps} /></td>
                  <td className="gw-col-num"><Rate rate={entry.dtps} /></td>
                  <td className="gw-col-num">{formatNumber(entry.deaths)}</td>
                  <td className={`cl-trend cl-trend--${entry.trend?.direction || 'none'}`}>{trendText(entry.trend, days)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="What killed you" className="cl-panel" description={`Your own deaths in the last ${days} days, by killing blow.`} actions={<Provenance value="observed" />}>
        {data.topDeaths.length ? (
          <ol className="cl-deaths">
            {data.topDeaths.map((entry) => (
              <li key={`${entry.spellId}:${entry.npcId}`}>
                <span className="cl-deaths__what">{entry.name || (entry.spellId ? `Spell ${entry.spellId}` : 'Melee')}</span>
                <span className="cl-muted">{entry.npcName || (entry.npcId ? <em>Unidentified creature (NPC {entry.npcId})</em> : 'Unknown source')}</span>
                <span className="cl-muted">{entry.kinds.map(kindLabel).join(', ')}</span>
                <span className="cl-deaths__count">{entry.count}×</span>
              </li>
            ))}
          </ol>
        ) : <Line>No deaths in this window.</Line>}
      </Panel>
    </>
  )
}
