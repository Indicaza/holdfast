import { useCallback, useEffect, useState } from 'react'
import { PublicDataContext } from '../Api/publicData.js'
import { Button } from '../DesignSystem/index.js'
import Modal from '../Modal/Modal.jsx'
import PageShell from '../PageShell/PageShell.jsx'
import { GameTooltipCard } from '../Intelligence/GameTooltip.jsx'
import { recordReferenceTooltip } from '../Player/Dungeons/atlasModel.js'
import { navigate } from '../Navigation/navigation.js'
import CatalogBrowse, { CatalogFilters, CatalogIcon, CatalogSearch, Field } from './CatalogBrowse.jsx'
import { catalogLink, catalogRequest, catalogState } from './catalogLinks.js'
import './Items.css'
import { useSession } from '../Auth/sessionContext.js'
import '../Player/PlayerApp.css'
import { ItemMarketPanel } from '../Market/MarketComponents.jsx'
import { storedMarket } from '../Market/marketFormat.js'
import { useMarkets } from '../Market/useMarket.js'

const catalogApi = '/api/game-data/v1'

function RecipeList({ title, recipes, references, scope, truncated }) {
  const names = new Map(references.map((item) => [item.itemId, item.name]))
  const link = (id) => <a href={catalogLink(id, scope)}>{names.get(id) || `Item ${id}`}</a>
  return <section className="catalog-panel">
    <h2>{title}</h2>
    {recipes.length ? <ul className="catalog-recipes">{recipes.map((recipe) => <li key={recipe.recipeId}>
      <strong>{recipe.name}</strong><span>{recipe.professionName || 'Crafting'} · Recipe {recipe.recipeId}</span>
      <p>Makes {link(recipe.craftedItemId)}{recipe.minQuantity ? ` × ${recipe.minQuantity}${recipe.maxQuantity > recipe.minQuantity ? `–${recipe.maxQuantity}` : ''}` : ''}</p>
      <p>Ingredients: {recipe.reagents.length ? recipe.reagents.map((entry, index) => <span key={`${entry.itemId}:${index}`}>
        {index ? ', ' : ''}{link(entry.itemId)} × {entry.quantity}{entry.optional ? ' (optional)' : ''}
      </span>) : 'Not yet observed'}</p>
    </li>)}</ul> : <p>No recipes observed yet.</p>}
    {truncated ? <p>Showing the first 50 recipes.</p> : null}
  </section>
}

// A guest's prices come from the public Auction House's default market.
function GuestItemMarket({ itemId }) {
  const { status, marketKey, market, reload } = useMarkets()
  if (status === 'loading') return <p>Loading prices…</p>
  if (status === 'error') return <p>Prices could not be loaded. <button type="button" className="gw-btn gw-btn--xs" onClick={reload}>Retry</button></p>
  if (!marketKey) return <p>No Auction House data has been recorded yet.</p>
  return <>
    <p className="catalog-caption">{market.name}</p>
    <ItemMarketPanel key={itemId} itemId={itemId} marketKey={marketKey} showHistory={false} />
  </>
}

// The item's Auction House price. A signed-in player sees the market they
// last looked at; anyone else sees the public one.
function ItemMarket({ itemId }) {
  const session = useSession()
  return (
    <section className="catalog-panel gw-embed catalog-market">
      <h2>Auction House</h2>
      {session.authenticated ? <ItemMarketPanel itemId={itemId} marketKey={storedMarket()} showHistory={false} />
        : <PublicDataContext.Provider value={true}><GuestItemMarket itemId={itemId} /></PublicDataContext.Provider>}
    </section>
  )
}

function ItemFacts({ data, scope }) {
  const { item, sources, referenceSources = [], locations, evidence } = data
  // No render of the item says anything yet: its reference facts, marked as such.
  const reference = recordReferenceTooltip(item)
  return <>
    <section className="catalog-panel catalog-item">
      <CatalogIcon item={item} size={64} />
      <div><h2 className={item.qualityId == null ? '' : `item-quality-${item.qualityId}`}>{item.name}</h2><p>Item {item.itemId} · {item.referenceOnly ? 'Classic reference' : `Build ${item.gameBuild} · ${item.locale}`}</p>
        {[item.itemClass?.name, item.itemSubclass?.name].filter(Boolean).join(' · ')}
        {item.requiredLevel > 0 ? <p>Requires level {item.requiredLevel}</p> : null}
      </div>
      <div className="catalog-description">{item.tooltipLines?.length > 1 ? <>
        <p className="catalog-caption">Base item description</p>
        <GameTooltipCard item={item} />
      </> : reference ? <>
        <p className="catalog-caption">Reference facts</p>
        <GameTooltipCard item={{ ...item, tooltipLines: [] }} reference={reference} />
      </> : <p>{item.referenceOnly ? 'No item definition has been observed for the selected game version.' : 'A full base item description has not been observed yet.'}</p>}</div>
    </section>
    <ItemMarket itemId={item.itemId} />
    <section className="catalog-panel">
      <h2>Where it was observed</h2>
      <p><a href={`/map?item=item:${item.itemId}`}>Find this item in the World Atlas</a></p>
      <p className="catalog-caption">{evidence.note}</p>
      {sources.length ? <div className="catalog-table-wrap"><table><thead><tr><th>Source</th><th>Location</th><th>Evidence</th></tr></thead><tbody>
        {sources.map((source, index) => <tr key={index}>
          <td><strong>{source.name || (source.sourceId ? `${source.kind === 'creature' ? 'NPC' : 'Object'} ${source.sourceId}` : 'Unknown source')}</strong>
            <span>{source.activity === 'corpse_loot' ? 'Corpse loot' : source.discipline}{source.sourceId ? ` · ID ${source.sourceId}` : ''}</span></td>
          <td>{[source.instanceName || source.zone, source.mapId ? `Map ${source.mapId}` : '', source.difficultyId > 0 ? `Difficulty ${source.difficultyId}` : ''].filter(Boolean).join(' · ') || 'Not recorded'}</td>
          <td>{source.observations.toLocaleString()} sighting{source.observations === 1 ? '' : 's'}<span>{source.observedQuantity.toLocaleString()} unit{source.observedQuantity === 1 ? '' : 's'} offered{source.questLootObserved ? ' · Includes quest loot' : ''}</span></td>
        </tr>)}
      </tbody></table></div> : <p>No sources observed yet. Seeing an item in a bag does not tell us where it came from.</p>}
      {data.truncated.sources ? <p>Showing the first 50 sources.</p> : null}
      {referenceSources.length ? <>
        <h3>Dungeon reference sources</h3>
        <p>These Classic listings may differ in WoW Forever.</p>
        <ul>{referenceSources.map((source, index) => (
          <li key={`${source.instanceId}:${source.npcId}:${index}`}>
            <a href={`/dashboard/dungeons?open=${source.instanceId}`}>{source.dungeonName}</a>
            {source.bossName ? ` · ${source.bossName}` : ''}
          </li>
        ))}</ul>
        {data.truncated.referenceSources ? <p>Showing the first 50 reference sources.</p> : null}
      </> : null}
      {locations.length ? <details className="catalog-locations"><summary>Approximate map locations ({locations.length})</summary><ul>{locations.map((point, index) =>
        <li key={index}>Map {point.mapId}: {(point.x * 100).toFixed(0)}, {(point.y * 100).toFixed(0)} · Player position at {point.positionKind === 'player_at_loot' ? 'looting' : 'gathering'}</li>)}</ul>
        <p>Each point covers 2% of the map. Creatures and open water require at least three contributors. It is an approximate player location.</p>
      </details> : null}
    </section>
    <div className="catalog-recipe-columns">
      <RecipeList title="Created by" recipes={data.createdBy} references={data.references} scope={scope} truncated={data.truncated.createdBy} />
      <RecipeList title="Used in" recipes={data.usedBy} references={data.references} scope={scope} truncated={data.truncated.usedBy} />
    </div>
  </>
}

// One catalog request: its result once loaded, with a retry counter and
// whether the answer is for the current address.
function useCatalogRequest(requestUrl, retry, scopeQuery) {
  const [response, setResponse] = useState(null)
  useEffect(() => {
    if (!requestUrl) return undefined
    const controller = new AbortController()
    const setResult = (value) => {
      if (!controller.signal.aborted) setResponse({ ...value, url: requestUrl, scopeQuery, retry })
    }
    fetch(requestUrl, { signal: controller.signal }).then(async (response) => {
      if (response.status === 404) { setResult({ missing: true }); return }
      if (response.status === 400) {
        setResult({ error: 'Could not load the catalog with these filters.', invalid: true })
        return
      }
      if (!response.ok) throw new Error('Could not load the catalog. Please retry or choose another game version.')
      setResult({ data: await response.json() })
    }).catch((error) => { if (error.name !== 'AbortError') setResult({ error: error.message }) })
    return () => controller.abort()
  }, [requestUrl, scopeQuery, retry])
  const result = response?.url === requestUrl && response.retry === retry ? response : { loading: true }
  return { result, last: response }
}

// An item's facts over the catalog, as the Auction House opens its items:
// the catalog keeps its search, filters, page and scroll behind it.
function ItemModal({ itemId, scope, result, onClose, onRetry }) {
  const item = result.data?.item
  const label = item?.name || `Item ${itemId}`
  return (
    <Modal ariaLabel={label} hideHeader size="catalog" align="left" onClose={onClose}>
      <div className="gw-embed catalog-modal">
        {result.error ? <div className="catalog-panel catalog-error" role="alert"><p>{result.error}</p><Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button></div>
          : result.missing ? <p className="catalog-panel">This item has not been observed in the selected game version.</p>
          : item ? <ItemFacts data={result.data} scope={scope} />
          : <p className="catalog-panel" role="status">Loading game facts…</p>}
      </div>
    </Modal>
  )
}

export default function Items({ itemId = null, queryString = '' }) {
  const [scopes, setScopes] = useState(null)
  const [facetsFor, setFacetsFor] = useState(null)
  const [scopeError, setScopeError] = useState('')
  const [retry, setRetry] = useState(0)
  const query = new URLSearchParams(queryString)
  const requestedBuild = query.get('build')
  const requestedLocale = query.get('locale')
  const state = catalogState(queryString)
  const scope = requestedBuild ? { gameBuild: requestedBuild, locale: requestedLocale || 'und' } : scopes?.[0]
  const gameBuild = scope?.gameBuild
  const locale = scope?.locale
  const scopeQuery = scope ? `${new URLSearchParams({ build: gameBuild, locale })}` : ''
  // The catalog always browses; an item in the address opens over it.
  const requestUrl = !scope ? '' : `${catalogApi}${catalogRequest(scope, state)}`
  const itemUrl = !scope || !itemId ? '' : `${catalogApi}/items/${itemId}?${scopeQuery}`
  const { result, last: response } = useCatalogRequest(requestUrl, retry, scopeQuery)
  const { result: itemResult } = useCatalogRequest(itemUrl, retry, scopeQuery)
  // While the next results load, the last ones from this game version stay.
  const browse = result.data?.items ? result.data
    : result.loading && response?.scopeQuery === scopeQuery && response.data?.items ? response.data : null
  const facets = facetsFor?.scopeQuery === scopeQuery ? facetsFor.data : null

  useEffect(() => {
    const controller = new AbortController()
    setScopeError('')
    fetch(`${catalogApi}/scopes`, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('Could not load game versions.')
      const data = await response.json()
      if (!controller.signal.aborted) setScopes(data.scopes)
    }).catch((error) => { if (error.name !== 'AbortError') setScopeError(error.message) })
    return () => controller.abort()
  }, [retry])

  // Categories and filters add to browsing, which works without them.
  useEffect(() => {
    if (!scopeQuery) return undefined
    const controller = new AbortController()
    fetch(`${catalogApi}/facets?${scopeQuery}`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (data && !controller.signal.aborted) setFacetsFor({ scopeQuery, data }) })
      .catch(() => {})
    return () => controller.abort()
  }, [scopeQuery, retry])

  // A search closes an open item. Refining one that is already showing
  // replaces it, so Back leaves the search in one step.
  const browsing = !itemId
  const search = useCallback((q) => {
    if (!gameBuild) return
    const current = catalogState(window.location.search)
    navigate(catalogLink(null, { gameBuild, locale }, { ...current, q, after: '' }),
      { replace: browsing && Boolean(current.q), preserveScroll: browsing })
  }, [gameBuild, locale, browsing])

  // Closing: an item opened from the grid is one step back in history (so
  // Back and Close agree); a deep link lands on the catalog it sits over.
  const close = useCallback(() => {
    if (window.history.state?.catalogItem) window.history.back()
    else navigate(gameBuild ? catalogLink(null, { gameBuild, locale }, catalogState(queryString)) : `/items${window.location.search}`, { preserveScroll: true })
  }, [gameBuild, locale, queryString])

  const empty = scopes?.length === 0 && !requestedBuild
  const error = result.error || (!scope ? scopeError : '')
  // One toolbar row: search, the filters, and the game version. It sits at
  // the top of the results column, level with the category rail.
  const toolbar = <div className="catalog-toolbar">
      <CatalogSearch q={state.q} disabled={!scope} onSearch={search} />
      {scope && !error && !empty ? <CatalogFilters state={state} scope={scope} facets={facets} /> : null}
      {scope ? <Field id="catalog-version" label="Game version"><select id="catalog-version" className="gw-recessed catalog-version" value={`${gameBuild}/${locale}`} onChange={(event) => {
        const [build, lang] = event.target.value.split('/')
        navigate(catalogLink(itemId, { gameBuild: build, locale: lang }, { ...state, after: '' }))
      }}>
        {scopes?.some((entry) => entry.gameBuild === gameBuild && entry.locale === locale) ? null : <option value={`${gameBuild}/${locale}`}>Build {gameBuild} · {locale}</option>}
        {scopes?.map((entry) => <option key={`${entry.gameBuild}/${entry.locale}`} value={`${entry.gameBuild}/${entry.locale}`}>Build {entry.gameBuild} · {entry.locale === 'und' ? 'Language unknown' : entry.locale}</option>)}
      </select></Field> : null}
    </div>
  const browsable = scope && !error && !empty
  return <PageShell className="catalog-page" embedded>
    {browsable ? null : toolbar}
    {error ? <div className="catalog-panel catalog-error" role="alert"><p>{error}</p>{result.invalid ? <Button href={catalogLink(null, scope)} size="sm" variant="secondary">Clear filters</Button> : <Button size="sm" variant="secondary" onClick={() => setRetry((value) => value + 1)}>Retry</Button>}</div>
      : empty ? <p className="catalog-panel">No game facts have synced yet. Check back after Guildweaver has collected item data.</p>
      : scope ? <CatalogBrowse state={state} scope={scope} facets={facets} data={browse} loading={Boolean(result.loading)} toolbar={toolbar} />
      : <p className="catalog-panel" role="status">Loading game facts…</p>}
    {scope ? <p className="catalog-api"><a href={itemUrl || requestUrl}>Public game-data JSON</a> · Client-reported game facts · No player profiles</p> : null}
    {itemId && scope ? <ItemModal itemId={itemId} scope={scope} result={itemResult} onClose={close} onRetry={() => setRetry((value) => value + 1)} /> : null}
  </PageShell>
}
