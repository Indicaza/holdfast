import { useEffect, useState } from 'react'
import { PublicDataContext } from '../Api/publicData.js'
import { Button } from '../DesignSystem/index.js'
import PageShell from '../PageShell/PageShell.jsx'
import { GameTooltipCard, GameTooltipHover } from '../Intelligence/GameTooltip.jsx'
import { ItemIcon } from '../WowAssets/WowIcon.jsx'
import { navigate } from '../Navigation/navigation.js'
import { catalogLink, catalogParams } from './catalogLinks.js'
import './Items.css'
import { useSession } from '../Auth/sessionContext.js'
import '../Player/PlayerApp.css'
import { ItemMarketPanel } from '../Market/MarketComponents.jsx'
import { storedMarket } from '../Market/marketFormat.js'
import { useMarkets } from '../Market/useMarket.js'
import { QUALITY_NAMES } from '../Intelligence/inventoryModel.js'

const catalogApi = '/api/game-data/v1'

function CatalogIcon({ item, size }) {
  return <PublicDataContext.Provider value={true}><ItemIcon item={item} size={size} /></PublicDataContext.Provider>
}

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
  return <>
    <section className="catalog-panel catalog-item">
      <CatalogIcon item={item} size={64} />
      <div><h2 className={item.qualityId == null ? '' : `item-quality-${item.qualityId}`}>{item.name}</h2><p>Item {item.itemId} · {item.referenceOnly ? 'Classic reference' : `Build ${item.gameBuild} · ${item.locale}`}</p>
        {[item.itemClass?.name, item.itemSubclass?.name].filter(Boolean).join(' · ')}
        {item.requiredLevel > 0 ? <p>Requires level {item.requiredLevel}</p> : null}
      </div>
      <div className="catalog-description">{item.tooltipLines?.length ? <>
        <p className="catalog-caption">Base item description</p>
        <GameTooltipCard item={item} />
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

export default function Items({ itemId = null, queryString = '' }) {
  const [scopes, setScopes] = useState(null)
  const [response, setResponse] = useState(null)
  const [scopeError, setScopeError] = useState('')
  const [retry, setRetry] = useState(0)
  const query = new URLSearchParams(queryString)
  const requestedBuild = query.get('build')
  const requestedLocale = query.get('locale')
  const q = query.get('q') || ''
  const after = query.get('after') || ''
  const quality = query.get('quality') || ''
  const filters = { q, quality }
  const browseState = { ...filters, after }
  const scope = requestedBuild ? { gameBuild: requestedBuild, locale: requestedLocale || 'und' } : scopes?.[0]
  const gameBuild = scope?.gameBuild
  const locale = scope?.locale
  const requestUrl = scope ? `${catalogApi}/items${itemId ? `/${itemId}` : ''}?${catalogParams(scope, itemId ? {} : browseState)}` : ''
  const result = response?.url === requestUrl && response.retry === retry ? response : { loading: true }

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

  useEffect(() => {
    if (!requestUrl) return undefined
    const controller = new AbortController()
    const setResult = (value) => {
      if (!controller.signal.aborted) setResponse({ ...value, url: requestUrl, retry })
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
  }, [requestUrl, retry])

  const empty = scopes?.length === 0 && !requestedBuild
  const error = result.error || (!scope ? scopeError : '')
  return <PageShell className="catalog-page" embedded
    intro="Find items, observed loot sources, and crafting uses.">
    <div className="catalog-toolbar">
      <form onSubmit={(event) => { event.preventDefault(); if (scope) navigate(catalogLink(null, scope, { ...filters, q: new FormData(event.currentTarget).get('q').trim() })) }}>
        <label htmlFor="catalog-search">Search items</label>
        <div><input id="catalog-search" name="q" type="search" placeholder="Item name or ID" maxLength={100} defaultValue={q} key={q} />
          <Button type="submit" size="sm" disabled={!scope}>Search</Button></div>
      </form>
      {scope ? <label>Game version<select aria-label="Game version" value={`${gameBuild}/${locale}`} onChange={(event) => {
        const [build, lang] = event.target.value.split('/')
        navigate(catalogLink(itemId, { gameBuild: build, locale: lang }, filters))
      }}>
        {scopes?.some((entry) => entry.gameBuild === gameBuild && entry.locale === locale) ? null : <option value={`${gameBuild}/${locale}`}>Build {gameBuild} · {locale}</option>}
        {scopes?.map((entry) => <option key={`${entry.gameBuild}/${entry.locale}`} value={`${entry.gameBuild}/${entry.locale}`}>Build {entry.gameBuild} · {entry.locale === 'und' ? 'Language unknown' : entry.locale}</option>)}
      </select></label> : null}
      {scope && !itemId ? (
        <label>Quality<select value={quality} onChange={(event) => navigate(catalogLink(null, scope, { q, quality: event.target.value }))}>
          <option value="">Any quality</option>
          {QUALITY_NAMES.map((name, id) => <option key={name} value={id}>{name}</option>)}
          <option value="8">Token</option>
        </select></label>
      ) : null}
    </div>
    {itemId && scope ? <a href={catalogLink(null, scope, browseState)}>← Browse items</a> : null}
    {error ? <div className="catalog-panel catalog-error" role="alert"><p>{error}</p>{result.invalid ? <Button href={catalogLink(null, scope)} size="sm" variant="secondary">Clear filters</Button> : <Button size="sm" variant="secondary" onClick={() => setRetry((value) => value + 1)}>Retry</Button>}</div>
      : empty ? <p className="catalog-panel">No game facts have synced yet. Check back after Guildweaver has collected item data.</p>
      : result.loading ? <p className="catalog-panel" role="status">Loading game facts…</p>
      : result.missing ? <p className="catalog-panel">This item has not been observed in the selected game version.</p>
      : result.data?.item ? <ItemFacts data={result.data} scope={scope} />
      : result.data ? <>
        <div className="catalog-grid">{result.data.items.map((item) => <a className="catalog-result" href={catalogLink(item.itemId, scope, browseState)} key={item.itemId}>
          <GameTooltipHover item={item} anchor="parent">
            <CatalogIcon item={item} size={40} /><span><strong className={item.qualityId == null ? '' : `item-quality-${item.qualityId}`}>{item.name}</strong><small>Item {item.itemId}</small></span>
          </GameTooltipHover>
        </a>)}</div>
        {!result.data.items.length ? <p className="catalog-panel">No items match your search.</p> : null}
        {result.data.nextAfter ? <a className="catalog-next" href={catalogLink(null, scope, { ...filters, after: result.data.nextAfter })}>Next items →</a> : null}
      </> : null}
    {scope ? <p className="catalog-api"><a href={requestUrl}>Public game-data JSON</a> · Client-reported game facts · No player profiles</p> : null}
  </PageShell>
}
