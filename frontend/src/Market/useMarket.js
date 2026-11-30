import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { apiJson } from '../Api/apiClient.js'
import { usePublicData } from '../Api/publicData.js'
import { marketChoices } from './marketBrowse.js'
import { resolveMarket, storeMarket, storedMarket } from './marketFormat.js'

export const MARKET_API = '/api/market'
export const PUBLIC_MARKET_API = '/api/game-data/v1/auction-house'

export function useMarketApi() {
  return usePublicData() ? PUBLIC_MARKET_API : MARKET_API
}

// A GET resource with reload(). Keeps the last data on screen while a new
// request runs, so tables do not flash when sorting or paging.
export function useMarketResource(url, { enabled = true } = {}) {
  const publicRead = url?.startsWith(PUBLIC_MARKET_API)
  const [state, setState] = useState({ url, status: url && enabled ? 'loading' : 'idle', data: null, error: null })
  const [version, setVersion] = useState(0)
  const reload = useCallback(() => setVersion((value) => value + 1), [])
  useEffect(() => {
    if (!url || !enabled) {
      setState({ url, status: 'idle', data: null, error: null })
      return undefined
    }
    const controller = new AbortController()
    setState((current) => current.data && (!publicRead || current.url === url)
      ? { ...current, url, status: 'refreshing' }
      : { url, status: 'loading', data: null, error: null })
    apiJson(url, { signal: controller.signal, ...(publicRead ? { credentials: 'omit' } : {}) })
      // A response that lost the race to a newer request is dropped.
      .then((data) => { if (!controller.signal.aborted) setState({ url, status: 'ready', data, error: null }) })
      .catch((error) => {
        if (controller.signal.aborted) return
        setState({ url, status: error?.status === 404 ? 'missing' : 'error', data: null, error })
      })
    return () => controller.abort()
  }, [url, enabled, version, publicRead])
  if (publicRead && state.url !== url) return { status: 'loading', data: null, error: null, reload }
  return { ...state, reload }
}

export async function marketWrite(url, { method = 'PUT', body } = {}) {
  return apiJson(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

// The markets and the one the player is looking at: the URL's, else the
// remembered one if it belongs to the chosen server, else that server's
// house of the player's faction that has listings.
export function useMarkets(requested = '', server = '', faction = '') {
  const publicData = usePublicData()
  const api = useMarketApi()
  const markets = useMarketResource(`${api}/markets`)
  const list = useMemo(() => markets.data?.markets || [], [markets.data])
  const candidates = useMemo(() => marketChoices(list, server, faction).autoKeys, [list, server, faction])
  const marketKey = publicData && requested
    ? list.find((entry) => entry.marketKey === requested)?.marketKey || ''
    : resolveMarket(list, requested, publicData ? '' : storedMarket(), candidates)
  useEffect(() => { if (marketKey && !publicData) storeMarket(marketKey) }, [marketKey, publicData])
  return { status: markets.status, markets: list, sources: markets.data?.sources, marketKey, market: list.find((entry) => entry.marketKey === marketKey) || null, reload: markets.reload }
}

// Prices for a set of items in the remembered market, for reusable price
// cells (dungeon loot, recipes, wishlists).
export function useItemPrices(itemIds = [], marketKey = '') {
  const market = marketKey || storedMarket()
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(Number(id))).map(Number))].sort((a, b) => a - b).slice(0, 500)
  const url = market && ids.length ? `/api/market/prices?market=${encodeURIComponent(market)}&items=${ids.join(',')}` : ''
  const result = useMarketResource(url)
  const byItem = new Map((result.data?.prices || []).map((entry) => [entry.item.itemId, entry]))
  return { status: result.status, marketKey: market, prices: byItem }
}

// Debounced suggestions while typing: their own small request, separate
// from the search, cancelled when the text changes. A number suggests the
// item with that id.
export function useSuggestions(query, marketKey) {
  const api = useMarketApi()
  const publicData = usePublicData()
  const [result, setResult] = useState(null)
  const timer = useRef(null)
  useEffect(() => {
    clearTimeout(timer.current)
    const q = String(query || '').trim().slice(0, 60)
    if ((q.length < 2 && !/^#?\d+$/.test(q)) || (publicData && !marketKey)) {
      setResult(null)
      return undefined
    }
    const controller = new AbortController()
    timer.current = setTimeout(() => {
      apiJson(`${api}/suggest?q=${encodeURIComponent(q)}&market=${encodeURIComponent(marketKey || '')}`, { signal: controller.signal, retry: false, ...(publicData ? { credentials: 'omit' } : {}) })
        .then((data) => { if (!controller.signal.aborted) setResult({ api, marketKey, query, suggestions: data.suggestions || [] }) })
        .catch(() => {})
    }, 200)
    return () => { clearTimeout(timer.current); controller.abort() }
  }, [api, query, marketKey, publicData])
  return result?.api === api && (!publicData || (result.marketKey === marketKey && result.query === query)) ? result.suggestions : []
}

// Price and supply history of one item variant in one market. Fetched only
// where it is shown (an inspector's History tab, the History tab), never in
// the default Browse view.
export function useItemHistory({ itemId, itemKey = '', marketKey = '', range = '7d', enabled = true }) {
  const api = useMarketApi()
  const variant = itemKey ? `&key=${encodeURIComponent(itemKey)}` : ''
  return useMarketResource(enabled && itemId && marketKey ? `${api}/items/${itemId}/history?market=${encodeURIComponent(marketKey)}&range=${range}${variant}` : '')
}

// One item in one market, as the item panel, the inspectors and the
// Appraiser read it: the same endpoints for every view of an item.
export function useItemMarket({ itemId, itemKey = '', marketKey = '', analysis = true }) {
  const api = useMarketApi()
  const publicData = usePublicData()
  const variant = itemKey ? `&key=${encodeURIComponent(itemKey)}` : ''
  const detail = useMarketResource(itemId && (!publicData || marketKey) ? `${api}/items/${itemId}?market=${encodeURIComponent(marketKey || '')}${variant}` : '')
  // Without a chosen market, the server picks one that has the item (and says so).
  const market = marketKey || detail.data?.marketKey || ''
  const focusKey = detail.data?.itemKey || itemKey
  const metrics = useMarketResource(!publicData && analysis && itemId && market ? `/api/market/items/${itemId}/analysis?market=${encodeURIComponent(market)}${focusKey ? `&key=${encodeURIComponent(focusKey)}` : ''}` : '')
  const here = detail.data?.variants?.find((entry) => entry.itemKey === focusKey) || null
  return { detail, analysis: metrics, marketKey: market, focusKey, here }
}
