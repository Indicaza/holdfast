// The explore views' pure logic: where each drop is best farmed, and the
// shared scale for rate bars. Tested without a browser.

import { disciplineLabel, formatCount, formatRate, observationLabel, sourceKindLabel, titleCase } from '../Intelligence/Farming/farmingModel.js'

const CONFIDENCE_RANK = Object.freeze({ low: 0, medium: 1, high: 2, very_high: 3 })

export function confidenceRank(confidence) {
  return CONFIDENCE_RANK[confidence] ?? 0
}

// Every notable drop across the sources, each with the source that gives it
// most often. A low-sample rate never beats a trustworthy one: a 7% from 14
// gathers is a hint, a 4.7% from 900 is a finding. Sorted rarest-quality
// first, then by chance.
export function bestPlacesToFarm(sources = []) {
  const byItem = new Map()
  for (const source of sources) {
    for (const drop of source.drops || []) {
      if (!drop?.itemKey) continue
      const entry = byItem.get(drop.itemKey) || { item: drop, places: [] }
      entry.places.push({ source, drop })
      byItem.set(drop.itemKey, entry)
    }
  }
  const trusted = (place) => confidenceRank(place.drop.confidence) >= 1
  return [...byItem.values()]
    .map((entry) => {
      const places = [...entry.places].sort((a, b) => (
        Number(trusted(b)) - Number(trusted(a))
        || (Number(b.drop.rate) || 0) - (Number(a.drop.rate) || 0)
        || (Number(b.drop.observations) || 0) - (Number(a.drop.observations) || 0)
      ))
      return { item: entry.item, best: places[0], places }
    })
    .sort((a, b) => (
      (Number(b.item.qualityId) || 0) - (Number(a.item.qualityId) || 0)
      || (Number(b.best.drop.rate) || 0) - (Number(a.best.drop.rate) || 0)
    ))
}

// The scale a table of rate bars shares: the largest likely-range top, so
// every bar and its range fit. Never zero.
export function rateScale(entries = []) {
  const max = entries.reduce((best, entry) => Math.max(best, Number(entry?.high) || 0, Number(entry?.rate) || 0), 0)
  return max > 0 ? Math.min(1, max) : 1
}

// Client-side ordering for the source table's columns the server does not
// sort by.
export function sortSources(sources = [], { key = 'observations', direction = 'desc' } = {}) {
  const sign = direction === 'asc' ? 1 : -1
  const value = (source) => {
    switch (key) {
      case 'name': return String(source.name || '').toLowerCase()
      case 'zone': return String(source.primaryZone || '').toLowerCase()
      case 'chance': return Math.max(0, ...(source.matches?.length ? source.matches : source.drops || []).map((drop) => Number(drop.rate) || 0))
      case 'recent': return Date.parse(source.lastObservedAt) || 0
      default: return Number(source.observations) || 0
    }
  }
  return [...sources].sort((a, b) => {
    const left = value(a)
    const right = value(b)
    if (left < right) return -1 * sign
    if (left > right) return 1 * sign
    return String(a.name || '').localeCompare(String(b.name || ''))
  })
}

// Opens a source's page in place (the href keeps it a real link).
export function sourceHref(sourceKey, { item = '' } = {}) {
  const params = new URLSearchParams()
  params.set('source', sourceKey)
  if (item) params.set('item', item)
  const server = new URLSearchParams(globalThis.location?.search || '').get('server')
  if (server) params.set('server', server)
  params.set('view', 'drops')
  return `/map?${params}`
}

// Opens a source's details on the map. Creatures' loot is only there (the drop
// rates cover gathering), and so is everything a guest can open.
export function mapSourceHref(sourceKey) {
  const params = new URLSearchParams({ resource: sourceKey })
  const server = new URLSearchParams(globalThis.location?.search || '').get('server')
  if (server) params.set('server', server)
  return `/map?${params}`
}

// Public sources carry their kind only in their key (mining:ore-vein:…).
function sourceKind(source) {
  return source.kind || String(source.sourceKey || '').split(':')[1] || ''
}

function sourceEntry(source, type, group, publicData) {
  const place = source.primaryZone || (source.zones ? `${formatCount(source.zones)} zone${source.zones === 1 ? '' : 's'}` : '')
  return {
    id: `source:${source.sourceKey}`,
    group,
    kind: type,
    type: type === 'creature' ? 'Creature' : sourceKindLabel(sourceKind(source)) || 'Resource',
    remote: true,
    label: source.name,
    detail: [
      source.discipline === 'loot' ? titleCase(source.creatureType) : disciplineLabel(source.discipline),
      place,
      `${formatCount(source.observations)} ${observationLabel(source.discipline, source.observations)}`,
    ].filter(Boolean).join(' · '),
    source,
    href: publicData || source.discipline === 'loot' ? mapSourceHref(source.sourceKey) : sourceHref(source.sourceKey),
  }
}

// Everything the palette can jump to, in the order it lists them: items (drops
// that match, then the catalog), resources, creatures, the player's characters
// and the app's pages. Sources and items are the server's answer to
// `remoteQuery`, which trails what is typed (`query`) while a search runs.
export function paletteEntries({ query = '', remoteQuery = query, sources = [], items = [], itemHref, characters = [], views = [], publicData = false } = {}) {
  const needle = query.trim().toLowerCase()
  const searched = Boolean(remoteQuery?.trim())
  const matches = (value) => !needle || String(value || '').toLowerCase().includes(needle)
  const entries = []

  if (searched) {
    const drops = sources.flatMap((source) => (source.matches || []).map((match) => ({ source, match })))
      .sort((a, b) => (Number(b.match.rate) || 0) - (Number(a.match.rate) || 0))
      .slice(0, 6)
    for (const { source, match } of drops) {
      entries.push({
        id: `drop:${source.sourceKey}:${match.itemKey}`,
        group: 'Items',
        kind: 'item',
        type: 'Drop',
        remote: true,
        label: match.name,
        detail: `${formatRate(match.rate)} from ${source.name}${source.primaryZone ? ` · ${source.primaryZone}` : ''}`,
        item: match,
        source,
        href: sourceHref(source.sourceKey, { item: match.itemKey }),
      })
    }
    for (const item of items) {
      entries.push({
        id: `item:${item.itemId}`,
        group: 'Items',
        kind: 'item',
        type: 'Item',
        remote: true,
        label: item.name,
        detail: item.category?.length ? item.category.join(' · ') : 'Item Catalog',
        item,
        href: itemHref?.(item),
      })
    }
  }

  const creatures = sources.filter((source) => sourceKind(source) === 'creature')
  const resources = sources.filter((source) => sourceKind(source) !== 'creature')
  if (searched) {
    entries.push(...resources.slice(0, 6).map((source) => sourceEntry(source, 'resource', 'Resources', publicData)))
    entries.push(...creatures.slice(0, 5).map((source) => sourceEntry(source, 'creature', 'Creatures', publicData)))
  } else {
    entries.push(...sources.slice(0, 5).map((source) =>
      sourceEntry(source, sourceKind(source) === 'creature' ? 'creature' : 'resource', 'Most observed', publicData)))
  }

  for (const character of characters.filter((entry) => matches(entry.name) || matches(entry.className) || matches(entry.realm)).slice(0, needle ? 5 : 3)) {
    entries.push({
      id: `character:${character.id}`,
      group: 'Your characters',
      kind: 'character',
      type: 'Character',
      label: character.name,
      detail: [character.level ? `Level ${character.level}` : '', character.race, character.className, character.realm].filter(Boolean).join(' · '),
      character,
    })
  }

  for (const view of views.filter((entry) => matches(entry.label) || matches(entry.description))) {
    entries.push({ id: `view:${view.id}`, group: 'Go to', kind: 'view', type: 'Page', label: view.label, detail: view.description, icon: view.icon, href: view.href })
  }

  return entries
}
