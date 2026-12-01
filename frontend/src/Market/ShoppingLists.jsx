import { useRef, useState } from 'react'

import { AuctionItem } from './AuctionParts.jsx'
import { Coins } from './MarketComponents.jsx'
import { marketWrite, useMarketResource } from './useMarket.js'

const LISTS = '/api/market/lists'

function ListItem({ entry, listId, onInspect, busy, save, canInspect }) {
  const { item } = entry
  const path = `${LISTS}/${listId}/items/${item.itemId}`
  const quantity = useRef(null)
  const purchased = useRef(null)
  return (
    <li className="ah-shopping-item">
      <div className="ah-shopping-item__name">
        <AuctionItem item={item} size={26} onClick={canInspect ? () => onInspect(item) : undefined} />
        {entry.note ? <small>{entry.note}</small> : null}
      </div>
      <form onSubmit={(event) => {
        event.preventDefault()
        save(path, { body: { quantity: Number(quantity.current.value), purchased: Number(purchased.current.value) } })
      }}>
        <label>Target <input ref={quantity} className="gw-recessed" type="number" min="1" max="100000" defaultValue={entry.quantity} required /></label>
        <label>Bought <input ref={purchased} className="gw-recessed" type="number" min="0" max="100000" defaultValue={entry.purchased} required /></label>
        <button type="submit" className="ah-button gw-tactile" disabled={busy}>Save</button>
        <button type="button" className="ah-button gw-tactile" disabled={busy} onClick={() => save(path, { method: 'DELETE' })}>Remove</button>
      </form>
      <div className="ah-shopping-item__cost">
        {entry.estimatedCost === null ? (entry.purchased >= entry.quantity ? 'Complete' : 'Price unavailable') : <Coins value={entry.estimatedCost} />}
      </div>
    </li>
  )
}

export default function ShoppingLists({ market, listId, addItemId, onSelect, onClearItem, onInspect }) {
  const resource = useMarketResource(market ? `${LISTS}?market=${encodeURIComponent(market.marketKey)}` : LISTS)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const lists = resource.data?.lists || []
  const active = listId ? lists.find((list) => String(list.id) === listId) : lists[0]
  const estimate = market && active?.estimate
  const allMissing = estimate && estimate.missingPrices > 0 && !active.items.some((entry) => entry.estimatedCost !== null && entry.purchased < entry.quantity)

  async function save(path, options, after) {
    setBusy(true)
    setMessage('')
    try {
      const result = await marketWrite(path, options)
      resource.reload()
      after?.(result)
      setMessage('Shopping list updated.')
    } catch {
      setMessage('Could not update the shopping list. Check your connection or list limits and retry.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ah-shopping gw-glass" aria-label="Shopping lists" aria-busy={resource.status === 'loading'}>
      <div className="ah-shopping__tools">
        {lists.length ? (
          <label>Saved list
            <select className="gw-recessed" value={active ? String(active.id) : ''} onChange={(event) => onSelect(event.target.value)}>
              {!active ? <option value="" disabled>Choose a list</option> : null}
              {lists.map((list) => <option value={list.id} key={list.id}>{list.name}</option>)}
            </select>
          </label>
        ) : null}
        <form onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          const name = new FormData(form).get('name').trim()
          if (name) save(LISTS, { method: 'POST', body: { name } }, ({ list }) => { form.reset(); onSelect(String(list.id)) })
        }}>
          <label>New list <input className="gw-recessed" name="name" maxLength={60} required /></label>
          <button type="submit" className="ah-button gw-tactile" disabled={busy}>Create list</button>
        </form>
      </div>
      {message ? <p className="ah-shopping__message" role="status">{message}</p> : null}
      {resource.status === 'loading' ? <p className="ah-empty">Loading lists…</p> : null}
      {resource.status === 'error' || resource.status === 'missing' ? (
        <p className="ah-empty">Shopping lists could not be loaded. <button type="button" className="ah-button gw-tactile" onClick={resource.reload}>Retry</button></p>
      ) : null}
      {resource.status === 'ready' && !active ? <p className="ah-empty">{listId ? 'This shopping list is unavailable.' : 'Create a list to track items you plan to buy.'}</p> : null}
      {active ? (
        <>
          <div className="ah-shopping__summary">
            <h3>{active.name}</h3>
            {estimate && active.items.length ? <span title={estimate.basis}>Estimated remaining cost <strong>{allMissing ? 'Unavailable' : <Coins value={estimate.copper} />}</strong>{estimate.missingPrices ? ` · ${estimate.missingPrices} without prices` : ''}</span> : null}
          </div>
          <form className="ah-shopping__add" key={`${active.id}:${addItemId}`} onSubmit={(event) => {
            event.preventDefault()
            const form = event.currentTarget
            const draft = new FormData(form)
            save(`${LISTS}/${active.id}/items/${Number(draft.get('item'))}`, { body: { quantity: Number(draft.get('quantity')) } }, () => {
              form.reset()
              if (addItemId) onClearItem()
            })
          }}>
            <label>Item ID <input name="item" className="gw-recessed" type="number" min="1" max="999999999" defaultValue={addItemId} required /></label>
            <label>Quantity <input name="quantity" className="gw-recessed" type="number" min="1" max="100000" defaultValue="1" required /></label>
            <button type="submit" className="ah-button gw-tactile" disabled={busy}>Add item</button>
          </form>
          {active.items.length ? <ul className="ah-shopping-items">
            {active.items.map((entry) => (
              <ListItem key={`${active.id}:${entry.item.itemId}:${entry.quantity}:${entry.purchased}`} entry={entry} listId={active.id} onInspect={onInspect} busy={busy} save={save} canInspect={Boolean(market)} />
            ))}
          </ul> : <p className="ah-empty">This list is empty. Add an item here or select one in Browse Auctions.</p>}
        </>
      ) : null}
    </section>
  )
}
