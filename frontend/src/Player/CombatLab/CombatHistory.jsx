import { useEffect, useMemo, useState } from 'react'

import { apiJson } from '../../Api/apiClient.js'
import { useLiveResource } from '../../Live/useLiveResource.js'
import Modal from '../../Modal/Modal.jsx'
import { ErrorState, Panel, SkeletonRows } from '../ui.jsx'
import {
  abilityRows,
  apiErrorMessage,
  completenessCaveats,
  encounterRowView,
  formatDuration,
  formatNumber,
  formatWhen,
  kindLabel,
  outcomeLabel,
} from './combatLabModel.js'
import { CombatLoggingHelp } from './CombatOverview.jsx'
import { Line, Provenance } from './combatLabParts.jsx'
import { characterApi } from './combatLabApi.js'

const PAGE_SIZE = 25
const TOPICS = ['player']

function Num({ value }) {
  return value === null || value === undefined ? <span className="cl-muted">—</span> : formatNumber(value)
}

// The character's fights, newest first, in a list that scrolls inside its
// panel; older pages load on demand (the API's cursor).
export default function CombatHistory({ character }) {
  const firstUrl = characterApi(character.id, `/encounters?limit=${PAGE_SIZE}`)
  const first = useLiveResource(firstUrl, { topics: TOPICS })
  const [older, setOlder] = useState({ base: null, items: [], cursor: null, status: 'idle', error: null })
  const [openKey, setOpenKey] = useState('')

  // Older pages belong to the first page they continued; a refreshed first
  // page starts over.
  const extra = older.base === first.data ? older : { base: first.data, items: [], cursor: first.data?.nextCursor || null, status: 'idle', error: null }
  const rows = useMemo(() => [...(first.data?.items || []), ...extra.items].map(encounterRowView), [first.data, extra.items])

  async function loadOlder() {
    const base = first.data
    setOlder({ ...extra, status: 'loading', error: null })
    try {
      const page = await apiJson(characterApi(character.id, `/encounters?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(extra.cursor)}`))
      setOlder({ base, items: [...extra.items, ...(page?.items || [])], cursor: page?.nextCursor || null, status: 'idle', error: null })
    } catch (error) {
      setOlder({ ...extra, base, status: 'error', error })
    }
  }

  if (first.status === 'loading' || first.status === 'idle') return <SkeletonRows rows={8} label="Loading combat history" />
  if (first.status !== 'ready') return <ErrorState onRetry={first.reload}>Your combat history could not be loaded.</ErrorState>

  return (
    <Panel title="Combat history" className="cl-panel" flush description="Newest first. Rates are per second of combat." actions={<Provenance value="observed" />}>
      {rows.length ? (
        <div className="cl-scroll" role="region" aria-label="Fights" tabIndex={0}>
          <table className="gw-table cl-table cl-history">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Fight</th>
                <th scope="col">Kind</th>
                <th scope="col">Outcome</th>
                <th scope="col" className="gw-col-num">Duration</th>
                <th scope="col" className="gw-col-num">DPS</th>
                <th scope="col" className="gw-col-num">HPS</th>
                <th scope="col" className="gw-col-num">DTPS</th>
                <th scope="col" className="gw-col-num">Deaths</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="is-link" onClick={() => setOpenKey(row.key)}>
                  <td className="cl-nowrap cl-muted">{formatWhen(row.startedAt)}</td>
                  <td>
                    <button type="button" className="cl-row-button" onClick={(event) => { event.stopPropagation(); setOpenKey(row.key) }}>{row.title}</button>
                    {row.where ? <span className="gw-cell-sub">{row.where}</span> : null}
                    {row.complete ? null : <span className="gw-cell-sub cl-warn">Partial log</span>}
                  </td>
                  <td className="cl-nowrap">{row.kindLabel}</td>
                  <td><span className={`cl-outcome cl-outcome--${row.outcomeTone}`}>{row.outcomeLabel}</span></td>
                  <td className="gw-col-num">{row.duration}</td>
                  <td className="gw-col-num"><Num value={row.dps} /></td>
                  <td className="gw-col-num"><Num value={row.hps} /></td>
                  <td className="gw-col-num"><Num value={row.dtps} /></td>
                  <td className="gw-col-num">{row.deaths || <span className="cl-muted">0</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="cl-more">
            {extra.cursor ? (
              <button type="button" className="gw-btn gw-btn--sm" onClick={loadOlder} disabled={extra.status === 'loading'}>
                {extra.status === 'loading' ? 'Loading…' : 'Load older fights'}
              </button>
            ) : <span className="cl-muted">{rows.length} fight{rows.length === 1 ? '' : 's'}, all shown.</span>}
            {extra.status === 'error' ? <span className="cl-warn" role="alert">{apiErrorMessage(extra.error, 'Older fights could not be loaded.')}</span> : null}
          </div>
        </div>
      ) : <div className="cl-pad"><CombatLoggingHelp name={character.name} /></div>}
      {openKey ? <EncounterDetail characterId={character.id} encounterKey={openKey} onClose={() => setOpenKey('')} /> : null}
    </Panel>
  )
}

function useEncounter(characterId, encounterKey) {
  const [state, setState] = useState({ key: '', data: null, error: null })
  useEffect(() => {
    let active = true
    apiJson(characterApi(characterId, `/encounters/${encodeURIComponent(encounterKey)}`))
      .then((data) => { if (active) setState({ key: encounterKey, data, error: null }) })
      .catch((error) => { if (active) setState({ key: encounterKey, data: null, error }) })
    return () => { active = false }
  }, [characterId, encounterKey])
  return state.key === encounterKey ? state : { key: encounterKey, data: null, error: null }
}

const at = (ms) => formatDuration(ms).replace(' s', 's')

export function EncounterDetail({ characterId, encounterKey, onClose }) {
  const { data, error } = useEncounter(characterId, encounterKey)
  const title = data ? (data.encounter?.name || data.zone?.name || kindLabel(data.kind)) : 'Fight'
  return (
    <Modal ariaLabel={title} hideHeader size="combat" align="left" onClose={onClose}>
      <div className="gw-embed cl cl-modal">
        <header className="cl-modal__head">
          <h2>{title}</h2>
          {data?.zone?.name && data?.encounter?.name ? <p>{data.zone.name}</p> : null}
        </header>
        {error ? <ErrorState>{apiErrorMessage(error, 'This fight could not be loaded.')}</ErrorState>
          : !data ? <SkeletonRows rows={6} label="Loading the fight" />
            : <EncounterBody data={data} />}
      </div>
    </Modal>
  )
}

function EncounterBody({ data }) {
  const abilities = abilityRows(data.abilities)
  const enemyNames = new Map((data.enemies || []).map((enemy) => [enemy.npcId, enemy.name]))
  const incomingNames = new Map((data.incoming || []).map((entry) => [entry.spellId, entry.name]))
  const caveats = completenessCaveats(data.completeness)
  const creature = (npcId) => enemyNames.get(npcId) || (npcId ? <em className="cl-muted">Unidentified creature (NPC {npcId})</em> : '—')
  const facts = [
    ['When', formatWhen(data.startedAt)],
    ['Duration', formatDuration(data.durationMs)],
    ['Kind', kindLabel(data.kind)],
    ['Outcome', outcomeLabel(data.outcome)],
    data.party?.size ? ['Group', `${data.party.size} player${data.party.size === 1 ? '' : 's'}`] : null,
    data.targets?.max ? ['Most targets at once', formatNumber(data.targets.max)] : null,
  ].filter(Boolean)

  return (
    <div className="cl-detail gw-stack">
      <dl className="cl-facts cl-facts--wide">
        {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <dl className="cl-facts">
        <div><dt>DPS</dt><dd>{formatNumber(data.rates?.dps)}</dd></div>
        <div><dt>HPS</dt><dd>{formatNumber(data.rates?.hps)}</dd></div>
        <div><dt>Damage taken per second</dt><dd>{formatNumber(data.rates?.dtps)}</dd></div>
        <div><dt>Deaths</dt><dd>{formatNumber(data.totals?.deaths)}</dd></div>
      </dl>
      <p className="cl-line"><Provenance value="observed" detail={data.gameBuild ? `build ${data.gameBuild}` : ''} /> From your combat log; only your own character is included.</p>

      {caveats.length ? (
        <section className="cl-caveats" aria-label="Completeness">
          <h3>Completeness</h3>
          <ul>{caveats.map((text) => <li key={text}>{text}</li>)}</ul>
        </section>
      ) : null}

      <section aria-labelledby="cl-abilities">
        <h3 id="cl-abilities" className="cl-h3">Your abilities</h3>
        {abilities.length ? (
          <div className="gw-table-wrap">
            <table className="gw-table gw-table--compact cl-table">
              <thead><tr><th scope="col">Ability</th><th scope="col" className="gw-col-num">Casts</th><th scope="col" className="gw-col-num">Hits</th><th scope="col" className="gw-col-num">Crit</th><th scope="col" className="gw-col-num">Damage</th><th scope="col" className="gw-col-num">Healing</th><th scope="col">Share of damage</th></tr></thead>
              <tbody>
                {abilities.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.name}{row.pet ? <span className="gw-cell-sub">Pet</span> : null}</th>
                    <td className="gw-col-num">{formatNumber(row.casts)}</td>
                    <td className="gw-col-num">{formatNumber(row.hits)}</td>
                    <td className="gw-col-num">{row.critPct === null ? '—' : `${row.critPct}%`}</td>
                    <td className="gw-col-num">{formatNumber(row.damage)}</td>
                    <td className="gw-col-num">{row.healing ? formatNumber(row.healing) : <span className="cl-muted">—</span>}</td>
                    <td><span className="cl-share"><i style={{ width: `${Math.round(row.share * 100)}%` }} /></span><small className="cl-muted">{Math.round(row.share * 100)}%</small></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Line>No abilities recorded.</Line>}
      </section>

      <section aria-labelledby="cl-incoming">
        <h3 id="cl-incoming" className="cl-h3">Damage taken</h3>
        {data.incoming?.length ? (
          <div className="gw-table-wrap">
            <table className="gw-table gw-table--compact cl-table">
              <thead><tr><th scope="col">Ability</th><th scope="col">From</th><th scope="col" className="gw-col-num">Hits</th><th scope="col" className="gw-col-num">Damage</th><th scope="col" className="gw-col-num">Biggest hit</th><th scope="col" className="gw-col-num">Avoided</th></tr></thead>
              <tbody>
                {data.incoming.map((entry, index) => (
                  <tr key={`${entry.spellId}-${entry.npcId}-${index}`}>
                    <th scope="row">{entry.name || (entry.spellId ? `Spell ${entry.spellId}` : 'Melee')}</th>
                    <td>{creature(entry.npcId)}</td>
                    <td className="gw-col-num">{formatNumber(entry.hits)}</td>
                    <td className="gw-col-num">{formatNumber(entry.damage)}</td>
                    <td className="gw-col-num">{formatNumber(entry.max)}</td>
                    <td className="gw-col-num">{formatNumber(entry.avoided)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Line>No damage taken was recorded.</Line>}
      </section>

      <section aria-labelledby="cl-auras">
        <h3 id="cl-auras" className="cl-h3">Buffs and debuffs</h3>
        {data.auras?.length ? (
          <ul className="cl-auras">
            {data.auras.map((aura, index) => (
              <li key={`${aura.spellId}-${aura.on}-${index}`}>
                <span>{aura.name || `Spell ${aura.spellId}`}</span>
                <span className="cl-muted">{aura.kind === 'debuff' ? 'Debuff' : 'Buff'} on {aura.on === 'target' ? 'target' : 'you'}</span>
                <span className="cl-num">{formatNumber(aura.uptimePct, 0)}% uptime</span>
              </li>
            ))}
          </ul>
        ) : <Line>No auras recorded.</Line>}
      </section>

      <section aria-labelledby="cl-death-events">
        <h3 id="cl-death-events" className="cl-h3">Deaths</h3>
        {data.deathEvents?.length ? (
          <ul className="cl-auras">
            {data.deathEvents.map((death, index) => (
              <li key={`${death.atMs}-${index}`}>
                <span>{incomingNames.get(death.killingSpellId) || (death.killingSpellId ? `Spell ${death.killingSpellId}` : 'Melee')}</span>
                <span className="cl-muted">{creature(death.killerNpcId)}</span>
                <span className="cl-num">at {at(death.atMs)} · {formatNumber(death.overkill)} overkill</span>
              </li>
            ))}
          </ul>
        ) : <Line>You did not die in this fight.</Line>}
      </section>
    </div>
  )
}
