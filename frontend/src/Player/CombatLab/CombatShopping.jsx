import { useId, useMemo, useState } from 'react'

import { apiJson } from '../../Api/apiClient.js'
import { Money } from '../../Intelligence/GameTooltip.jsx'
import { coins } from '../../Intelligence/inventoryModel.js'
import { ErrorState, ItemLabel, Panel, SkeletonRows } from '../ui.jsx'
import {
  DEFAULT_HORIZON,
  MAX_HORIZON,
  OBJECTIVES,
  apiErrorMessage,
  caveatLabel,
  formatCopper,
  formatNumber,
  frontierRows,
  goldToCopper,
  plannerItem,
  sourceLabel,
  unitLabel,
  usefulLevelsText,
  wishlistSummary,
} from './combatLabModel.js'
import { ConfidenceText, Line, Provenance } from './combatLabParts.jsx'
import { characterApi, useCombatLabPost } from './combatLabApi.js'

const SLOT_LABELS = {
  head: 'Head', neck: 'Neck', shoulder: 'Shoulder', back: 'Back', chest: 'Chest', wrist: 'Wrist', hands: 'Hands', waist: 'Waist',
  legs: 'Legs', feet: 'Feet', finger1: 'Ring', finger2: 'Ring', trinket1: 'Trinket', trinket2: 'Trinket', mainHand: 'Main hand',
  offHand: 'Off hand', ranged: 'Ranged', twoHand: 'Two-hand',
}

function slotLabel(entry) {
  return SLOT_LABELS[entry.hand === 'twoHand' ? 'twoHand' : entry.slot] || entry.slot || '—'
}

function Price({ copper }) {
  if (copper === null || copper === undefined) return <span className="cl-muted">No gold</span>
  return <Money money={coins(copper)} />
}

// "What should I buy": a gold budget, an objective and how many levels
// ahead, planned on request (POST shopping-list computes only). Adding the
// result to the wishlist is its own, explicit step.
export default function CombatShopping({ character }) {
  const formId = useId()
  const [budget, setBudget] = useState('')
  const [objective, setObjective] = useState('')
  const [horizon, setHorizon] = useState(String(DEFAULT_HORIZON))
  const [plan, setPlan] = useState({ status: 'idle', data: null, error: null })
  const [wish, setWish] = useState({ status: 'idle', message: '' })
  const post = useCombatLabPost()
  const atCap = Number(character.level) >= 60
  const budgetCopper = goldToCopper(budget)
  const horizonLevels = Number(horizon)
  const horizonValid = Number.isInteger(horizonLevels) && horizonLevels >= 0 && horizonLevels <= MAX_HORIZON
  const canPlan = budgetCopper !== null && horizonValid && plan.status !== 'loading'

  async function submit(event) {
    event.preventDefault()
    if (!canPlan) return
    setPlan({ status: 'loading', data: plan.data, error: null })
    setWish({ status: 'idle', message: '' })
    try {
      const data = await apiJson(characterApi(character.id, '/shopping-list'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ budgetCopper, horizonLevels, ...(objective ? { objective } : {}) }),
      })
      setPlan({ status: 'ready', data, error: null })
    } catch (error) {
      setPlan({ status: 'error', data: null, error })
    }
  }

  const data = plan.data
  const names = useMemo(() => new Map([...(data?.items || []), ...(data?.bestPerGold || [])].map((entry) => [entry.itemId, entry.data?.name || `Item ${entry.itemId}`])), [data])

  async function addToWishlist() {
    const itemIds = [...new Set((data?.items || []).map((entry) => entry.itemId))].slice(0, 20)
    if (!itemIds.length) return
    setWish({ status: 'working', message: '' })
    try {
      const result = await post(characterApi(character.id, '/shopping-list/wishlist'), { itemIds })
      if (result) setWish({ status: 'done', message: wishlistSummary(result.results, names) })
      else setWish({ status: 'idle', message: '' })
    } catch (error) {
      setWish({ status: 'error', message: apiErrorMessage(error, 'The wishlist could not be updated.') })
    }
  }

  return (
    <>
      <Panel title="What should I buy" className="cl-panel" description="The best set of upgrades for a gold budget, from what is listed on your auction house. Gains are estimates from a weight model, not simulations.">
        <form className="cl-form" onSubmit={submit} aria-label="Plan purchases">
          <label className="cl-field" htmlFor={`${formId}-budget`}>
            <span>Budget</span>
            <span className="gw-input cl-input">
              <input id={`${formId}-budget`} inputMode="decimal" autoComplete="off" placeholder="100" value={budget} onChange={(event) => setBudget(event.target.value)}
                aria-invalid={budget !== '' && budgetCopper === null} aria-describedby={`${formId}-budget-hint`} />
              <span className="cl-unit">gold</span>
            </span>
          </label>
          <label className="cl-field" htmlFor={`${formId}-objective`}>
            <span>Objective</span>
            <span className="gw-select">
              <select id={`${formId}-objective`} value={objective} onChange={(event) => setObjective(event.target.value)}>
                <option value="">Default for {character.name}</option>
                {OBJECTIVES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </span>
          </label>
          <label className="cl-field cl-field--narrow" htmlFor={`${formId}-horizon`}>
            <span>Levels ahead</span>
            <span className="gw-input cl-input">
              <input id={`${formId}-horizon`} type="number" min="0" max={MAX_HORIZON} step="1" value={horizon} disabled={atCap}
                onChange={(event) => setHorizon(event.target.value)} aria-invalid={!horizonValid} />
            </span>
          </label>
          <button type="submit" className="gw-btn gw-btn--primary" disabled={!canPlan}>{plan.status === 'loading' ? 'Planning…' : 'Plan purchases'}</button>
          <p id={`${formId}-budget-hint`} className="cl-hint">
            {budget !== '' && budgetCopper === null ? 'Enter a gold amount, for example 150 or 12.5.'
              : atCap ? 'At level 60 every item counts for the whole horizon.' : `Items you can use from level ${Math.max(1, Number(character.level) - 10) || '—'} up to ${horizonValid ? horizonLevels : '—'} levels ahead.`}
          </p>
        </form>
      </Panel>

      {plan.status === 'loading' && !data ? <SkeletonRows rows={5} label="Planning purchases" /> : null}
      {plan.status === 'error' ? <ErrorState>{apiErrorMessage(plan.error, 'The shopping list could not be planned.')}</ErrorState> : null}
      {data ? <ShoppingResult data={data} character={character} wish={wish} onWishlist={addToWishlist} /> : null}
    </>
  )
}

function ShoppingResult({ data, character, wish, onWishlist }) {
  const unit = unitLabel(data.model?.unit)
  const names = new Map((data.items || []).map((entry) => [entry.itemId, entry.data?.name || `Item ${entry.itemId}`]))
  const frontier = frontierRows(data.frontier, names)
  const modelDetail = data.model?.weightsVersion ? data.model.weightsVersion.replace('upgrade-weights/', 'weights ') : ''
  return (
    <>
      <Panel
        title="Shopping list"
        className="cl-panel"
        description={data.items.length ? `${formatCopper(data.spentCopper)} of ${formatCopper(data.budgetCopper)} · total gain ${formatNumber(data.totalValue, 1)} ${unit}` : null}
        actions={<><Provenance value="estimated" detail={modelDetail} /><ConfidenceText value={data.model?.confidence} /></>}
      >
        {data.items.length ? (
          <>
            <ul className="cl-buy" aria-label="Items to buy">
              {data.items.map((entry) => (
                <li key={`${entry.itemId}-${entry.slot}`} className="cl-buy__row">
                  <div className="cl-buy__item">
                    <ItemLabel item={plannerItem(entry)} size={32} />
                    <span className="cl-buy__source">{slotLabel(entry)} · {sourceLabel(entry.source)} <Provenance value={entry.source?.provenance} /></span>
                  </div>
                  <div className="cl-buy__price"><Price copper={entry.source?.priceCopper} /></div>
                  <div className="cl-buy__gain">
                    <strong>+{formatNumber(entry.value, 1)}</strong>
                    <small>{entry.gainPct !== null && entry.gainPct !== undefined ? `${formatNumber(entry.gainPct, 1)}% · ` : ''}{usefulLevelsText(entry)}</small>
                  </div>
                  {entry.caveats?.length ? (
                    <ul className="cl-buy__caveats" aria-label={`Caveats for ${entry.data?.name || 'this item'}`}>
                      {entry.caveats.map((code) => <li key={code}>{caveatLabel(code)}</li>)}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="cl-actions">
              <button type="button" className="gw-btn gw-btn--sm" onClick={onWishlist} disabled={wish.status === 'working'}>
                {wish.status === 'working' ? 'Adding…' : `Add ${data.items.length === 1 ? 'it' : `these ${data.items.length}`} to ${character.name}'s wishlist`}
              </button>
              {wish.message ? <span className={wish.status === 'error' ? 'cl-warn' : 'cl-muted'} role="status">{wish.message}</span> : null}
            </div>
          </>
        ) : !data.market ? <Line>No auction house prices are recorded for {character.name}&apos;s realm and faction yet, so nothing can be priced.</Line>
          : <Line>Nothing on your auction house improves {character.name} within this budget.</Line>}
      </Panel>

      {frontier.length > 1 ? (
        <Panel title="Budget and value" className="cl-panel" description={`What each budget buys at best. Gain in ${unit}.`}>
          <ol className="cl-frontier">
            {frontier.map((point) => (
              <li key={point.key}>
                <span className="cl-frontier__cost">{point.cost}</span>
                <span className="cl-frontier__bar" aria-hidden="true"><i style={{ width: `${point.width}%` }} /></span>
                <span className="cl-frontier__value">+{formatNumber(point.value, 1)}</span>
                <span className="cl-frontier__items">{point.items.join(', ')}</span>
              </li>
            ))}
          </ol>
        </Panel>
      ) : null}

      <details className="cl-notes">
        <summary>How this was worked out</summary>
        <ul>
          {[...(data.notes || []), ...(data.caveats || [])].map((text) => <li key={text}>{text}</li>)}
        </ul>
      </details>
    </>
  )
}
