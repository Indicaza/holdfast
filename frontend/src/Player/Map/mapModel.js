// The resource map's pure logic: its API URL, the camera (pan and zoom),
// source colours, and what to draw for the sources shown.

import { disciplineLabel } from '../../Intelligence/Farming/farmingModel.js'
import { WORLD, atlasZone, projectPoint } from './atlas.js'

export const MIN_ZOOM = 1
// The shallowest the deepest zoom ever is. The real limit depends on the
// screen (maxZoom): the smallest zone's map at about 1.6× its native size,
// however small the viewport. The art is 1002px a zone; deeper only blurs.
export const MAX_ZOOM = 20
// Screen pixels per world unit at the deepest zoom: the smallest zone
// (≈50 units across) drawn at about 1.6× its 1002px map, a typical zone at
// about 2.5×.
const DEEPEST_SCALE = 32
const MAX_ZOOM_CAP = 128
// Zoom thresholds: the world shows zone totals, a region shows heat, a zone
// shows individual spots. What each level draws fades across these, never
// switching at once (see layerWeights).
export const REGION_ZOOM = 2.1
export const ZONE_ZOOM = 5.5

export function smoothstep(edge0, edge1, value) {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

export function mapUrl({ discipline = '', sources = [], item = '' } = {}, { publicData = false, search = '' } = {}) {
  const params = new URLSearchParams()
  if (discipline) params.set('discipline', discipline)
  if (sources.length) params.set('source', sources.join(','))
  if (item) params.set('item', item)
  if (publicData && search) params.set('q', search)
  const query = params.toString()
  const base = publicData ? '/api/game-data/v1/world-atlas/map' : '/api/intelligence/farming/map'
  return `${base}${query ? `?${query}` : ''}`
}

// ------------------------------------------------------------------ Camera
// A view is the world point at the centre of the screen and a zoom, where
// zoom 1 fits the whole world in the viewport.

export function fitScale(size) {
  if (!size?.width || !size?.height) return 1
  return Math.min(size.width / WORLD.width, size.height / WORLD.height) * 0.96
}

export const HOME_VIEW = Object.freeze({ x: WORLD.width / 2, y: WORLD.height / 2, k: 1 })

// The deepest useful zoom for a viewport. A phone fits the world in a few
// hundred pixels, so it needs a larger k than a desktop to reach the same
// detail; without a size it is MAX_ZOOM.
export function maxZoom(size) {
  if (!size?.width || !size?.height) return MAX_ZOOM
  return Math.min(MAX_ZOOM_CAP, Math.max(MAX_ZOOM, DEEPEST_SCALE / fitScale(size)))
}

export function clampZoom(k, size) {
  return Math.min(maxZoom(size), Math.max(MIN_ZOOM, k))
}

// The land of both continents (every zone's rectangle, with a little sea
// around it). The world map's open ocean margins are not worth the room.
export const LAND_BOUNDS = Object.freeze({ x: 58, y: 54, width: 824, height: 526 })

// The opening view: the land filling the viewport, not the whole world map
// letterboxed with sea. Capped below where zone maps and heat take over
// (zoneArtOpacity, layerWeights), so it still reads as the world.
export function homeView(size) {
  if (!size?.width || !size?.height) return HOME_VIEW
  const view = fitBounds(LAND_BOUNDS, size, 1)
  return { ...view, k: Math.min(view.k, 1.42) }
}

// A tall, narrow map (a phone) shows the whole world as a thin strip. Start
// it filled top to bottom instead, centred across on x (the busiest data).
export function portraitHome(size, x = WORLD.width / 2) {
  if (!size?.width || !size?.height || size.height < size.width * 1.1) return null
  const cover = (size.height / WORLD.height) / (size.width / WORLD.width)
  return clampView({ x, y: WORLD.height / 2, k: Math.min(cover * 0.95, 3) }, size)
}

export function clampView(view, size) {
  const k = clampZoom(view.k, size)
  return {
    x: Math.min(WORLD.width, Math.max(0, view.x)),
    y: Math.min(WORLD.height, Math.max(0, view.y)),
    k,
  }
}

export function screenScale(view, size) {
  return fitScale(size) * view.k
}

export function toScreen(view, size, point) {
  const scale = screenScale(view, size)
  return { x: (point.x - view.x) * scale + size.width / 2, y: (point.y - view.y) * scale + size.height / 2 }
}

export function toWorld(view, size, point) {
  const scale = screenScale(view, size)
  return { x: (point.x - size.width / 2) / scale + view.x, y: (point.y - size.height / 2) / scale + view.y }
}

// Zoom by `factor` keeping the world point under `anchor` (screen) in place.
export function zoomAt(view, size, factor, anchor = { x: size.width / 2, y: size.height / 2 }) {
  const target = toWorld(view, size, anchor)
  const k = clampZoom(view.k * factor, size)
  const scale = fitScale(size) * k
  return clampView({
    x: target.x - (anchor.x - size.width / 2) / scale,
    y: target.y - (anchor.y - size.height / 2) / scale,
    k,
  }, size)
}

export function panBy(view, size, dx, dy) {
  const scale = screenScale(view, size)
  return clampView({ ...view, x: view.x - dx / scale, y: view.y - dy / scale }, size)
}

// The view that frames `bounds` (world units) with some room around it.
export function fitBounds(bounds, size, padding = 0.82) {
  const base = fitScale(size)
  const k = Math.min(size.width / (bounds.width * base), size.height / (bounds.height * base)) * padding
  return clampView({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2, k }, size)
}

export function zoomLevel(k) {
  if (k >= ZONE_ZOOM) return 'zone'
  if (k >= REGION_ZOOM) return 'region'
  return 'world'
}

export function easeInOut(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
}

// A point along a flight between two views: zoom moves in log space so the
// camera feels like it travels at a steady height.
export function interpolateView(from, to, t) {
  const e = easeInOut(Math.min(1, Math.max(0, t)))
  return {
    x: from.x + (to.x - from.x) * e,
    y: from.y + (to.y - from.y) * e,
    k: Math.exp(Math.log(from.k) + (Math.log(to.k) - Math.log(from.k)) * e),
  }
}

// The view with world point `world` under screen point `anchor` at zoom k:
// how a zoom keeps the spot under the cursor still while it animates.
export function viewAnchored(world, anchor, k, size) {
  const zoom = clampZoom(k, size)
  const scale = fitScale(size) * zoom
  return clampView({
    x: world.x - (anchor.x - size.width / 2) / scale,
    y: world.y - (anchor.y - size.height / 2) / scale,
    k: zoom,
  }, size)
}

// A camera flight that zooms out, travels and zooms back in, so a long trip
// never smears the map past at street level (van Wijk and Nuij's optimal
// path, as d3-zoom flies). `at(t)` takes 0–1; `duration` is in ms.
export function flightPath(from, to, size, { rho = 1.35, minMs = 320, maxMs = 1500 } = {}) {
  const span = (view) => (size?.width || WORLD.width) / (fitScale(size) * view.k)
  const w0 = span(from)
  const w1 = span(to)
  const dx = to.x - from.x
  const dy = to.y - from.y
  const d2 = dx * dx + dy * dy
  const rho2 = rho * rho
  let S
  let at
  if (d2 < 1e-9) {
    S = Math.log(w1 / w0) / rho
    at = (t) => ({ x: from.x + t * dx, y: from.y + t * dy, w: w0 * Math.exp(rho * t * S) })
  } else {
    const d1 = Math.sqrt(d2)
    const b0 = (w1 * w1 - w0 * w0 + rho2 * rho2 * d2) / (2 * w0 * rho2 * d1)
    const b1 = (w1 * w1 - w0 * w0 - rho2 * rho2 * d2) / (2 * w1 * rho2 * d1)
    const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0)
    const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1)
    S = (r1 - r0) / rho
    at = (t) => {
      const s = t * S
      const u = (w0 / (rho2 * d1)) * (Math.cosh(r0) * Math.tanh(rho * s + r0) - Math.sinh(r0))
      return { x: from.x + u * dx, y: from.y + u * dy, w: (w0 * Math.cosh(r0)) / Math.cosh(rho * s + r0) }
    }
  }
  const duration = Math.min(maxMs, Math.max(minMs, Math.abs(S) * 1000 * rho / Math.SQRT2 * 0.8))
  return {
    duration,
    at(t) {
      if (t >= 1) return { ...to }
      if (t <= 0) return { ...from }
      const point = at(easeInOut(t))
      return { x: point.x, y: point.y, k: (size?.width || WORLD.width) / (fitScale(size) * point.w) }
    },
  }
}

// ------------------------------------------------------------------ Level of detail
// Everything that changes with zoom fades by how big it is on screen, so
// zooming in or out is one continuous motion.

// Every zone's own map fades in over the world map together, as the
// continents fill the screen; deeper in, the world map (too coarse to
// enlarge further) fades out to the open sea beneath.
export function zoneArtOpacity(k) {
  return smoothstep(1.45, 2.3, k)
}

export function worldArtOpacity(k) {
  return 1 - smoothstep(2.1, 3.8, k)
}

// Zone names show while a zone is big enough to name and small enough that
// its own map's place names have not taken over.
export function zoneLabelOpacity(zone, scale, k) {
  const width = zone.rect.width * scale
  const enter = zone.city ? smoothstep(55, 90, width) : smoothstep(70, 120, width)
  const leave = 1 - smoothstep(520, 900, width)
  return enter * leave * smoothstep(1.2, 1.5, k)
}

// Labels that would overlap a bigger zone's label give way to it. Takes
// { zone, at, opacity } entries and the label font size; keeps the rest.
export function placeLabels(entries, fontSize = 13) {
  const placed = []
  const boxes = []
  const ordered = [...entries].sort((a, b) => (Number(a.zone.city) - Number(b.zone.city)) || (b.zone.rect.width * b.zone.rect.height - a.zone.rect.width * a.zone.rect.height))
  for (const entry of ordered) {
    const size = entry.zone.city ? fontSize * 0.85 : fontSize
    const width = entry.zone.name.length * size * 0.62 + 8
    const box = { left: entry.at.x - width / 2, right: entry.at.x + width / 2, top: entry.at.y - size, bottom: entry.at.y + size * 0.35 }
    if (boxes.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) continue
    boxes.push(box)
    placed.push(entry)
  }
  return placed
}

// How strongly each layer of points draws at zoom k: zone totals at the
// world, heat in between, single spots up close.
export function layerWeights(k, display = 'heat') {
  return {
    bubbles: 1 - smoothstep(1.55, 2.3, k),
    heat: display === 'heat' ? 0.5 + 0.2 * smoothstep(1.4, 2.6, k) - 0.32 * smoothstep(5, 14, k) : 0,
    dots: display === 'spots' ? 1 : smoothstep(7, 13, k),
    markers: smoothstep(ZONE_ZOOM - 0.6, ZONE_ZOOM + 0.8, k),
  }
}

// ------------------------------------------------------------------ Colours

const PALETTES = {
  herbalism: ['#6fd38b', '#c8e86b', '#41c9a6', '#e8d46a', '#97e3c2', '#9fcf5a', '#62b9a3', '#dff29a'],
  mining: ['#e0a065', '#f2c14e', '#e0784e', '#cfa77f', '#f59a63', '#b9895c'],
  fishing: ['#5cb8ea', '#8aa2ff', '#4fd8e3', '#a8cbff'],
  skinning: ['#e0876a', '#ec7272', '#d0a07a'],
  loot: ['#b796f0', '#e58ad6', '#9d8cff', '#d6b0ff'],
}

// One colour per source, from its profession's family, busiest source first.
export function sourceColors(sources = []) {
  const used = {}
  const colors = new Map()
  for (const source of [...sources].sort((a, b) => b.observations - a.observations)) {
    const family = PALETTES[source.discipline] ? source.discipline : 'loot'
    const index = used[family] || 0
    used[family] = index + 1
    colors.set(source.sourceKey, PALETTES[family][index % PALETTES[family].length])
  }
  return colors
}

// ------------------------------------------------------------------ Data

// Points placed on the atlas, for the sources shown. Points on maps the atlas
// does not draw (dungeons, new zones) are counted, not placed.
export function placePoints(points = [], zones = [], visible = null) {
  const names = new Map(zones.map((zone) => [zone.mapId, zone.zone]))
  const placed = []
  let unplaced = 0
  for (const point of points) {
    if (visible && !visible.has(point.sourceKey)) continue
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue
    const zone = atlasZone(point.mapId, names.get(point.mapId))
    if (!zone) {
      unplaced += point.observations || 0
      continue
    }
    placed.push({ ...point, zone, world: projectPoint(zone, point.x, point.y) })
  }
  return { placed, unplaced }
}

// Totals per atlas zone for the sources shown: the world view's bubbles.
export function zoneTotals(placed = []) {
  const totals = new Map()
  for (const point of placed) {
    const entry = totals.get(point.zone.mapId) || { zone: point.zone, observations: 0, bySource: new Map() }
    entry.observations += point.observations
    entry.bySource.set(point.sourceKey, (entry.bySource.get(point.sourceKey) || 0) + point.observations)
    totals.set(point.zone.mapId, entry)
  }
  return [...totals.values()]
    .map((entry) => ({
      zone: entry.zone,
      observations: entry.observations,
      topSource: [...entry.bySource.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
      sources: entry.bySource.size,
    }))
    .sort((a, b) => b.observations - a.observations)
}

// The busiest spots in a zone: neighbouring grid cells of the same source
// merge into one spot (within `radius` of the map), busiest first.
export function busiestSpots(placed = [], mapId, { radius = 0.02, limit = 5 } = {}) {
  const spots = []
  const candidates = placed.filter((point) => point.zone.mapId === mapId).sort((a, b) => b.observations - a.observations)
  for (const point of candidates) {
    const near = spots.find((spot) => spot.sourceKey === point.sourceKey && Math.hypot(spot.x - point.x, spot.y - point.y) <= radius)
    if (near) {
      const total = near.observations + point.observations
      near.x = (near.x * near.observations + point.x * point.observations) / total
      near.y = (near.y * near.observations + point.y * point.observations) / total
      near.observations = total
    } else {
      spots.push({ sourceKey: point.sourceKey, mapId, zone: point.zone, x: point.x, y: point.y, observations: point.observations })
    }
  }
  return spots
    .sort((a, b) => b.observations - a.observations)
    .slice(0, limit)
    .map((spot) => ({ ...spot, world: projectPoint(spot.zone, spot.x, spot.y) }))
}

// Where one source is gathered: per zone, busiest first.
export function sourceZones(placed = [], sourceKey) {
  const totals = new Map()
  for (const point of placed) {
    if (point.sourceKey !== sourceKey) continue
    const entry = totals.get(point.zone.mapId) || { zone: point.zone, observations: 0 }
    entry.observations += point.observations
    totals.set(point.zone.mapId, entry)
  }
  return [...totals.values()].sort((a, b) => b.observations - a.observations)
}

// One source's busiest spots across every zone.
export function sourceSpots(placed = [], sourceKey, { limit = 6 } = {}) {
  const own = placed.filter((point) => point.sourceKey === sourceKey)
  const zones = [...new Set(own.map((point) => point.zone.mapId))]
  return zones
    .flatMap((mapId) => busiestSpots(own, mapId, { limit }))
    .sort((a, b) => b.observations - a.observations)
    .slice(0, limit)
}

// The TomTom waypoint for a spot, to paste into the game's chat.
export function wayCommand(zone, x, y) {
  const part = (value) => (Math.min(1, Math.max(0, value)) * 100).toFixed(1)
  return `/way ${zone.name} ${part(x)} ${part(y)}`
}

// The in-game way to write a map position: "48.2, 27.5".
export function formatCoords(x, y) {
  const part = (value) => (Math.min(1, Math.max(0, value)) * 100).toFixed(1)
  return `${part(x)}, ${part(y)}`
}

const CREATURE_TYPES = {
  beast: 'Beasts',
  humanoid: 'Humanoids',
  dragonkin: 'Dragonkin',
  undead: 'Undead',
  elemental: 'Elementals',
  demon: 'Demons',
  giant: 'Giants',
  mechanical: 'Mechanical',
  critter: 'Critters',
  totem: 'Totems',
  'non-combat-pet': 'Non-combat pets',
  'gas-cloud': 'Gas clouds',
}
const UNCLASSIFIED = 'Unclassified'
const GATHERING = ['herbalism', 'mining', 'fishing', 'skinning', 'disenchanting', 'crafting']
const categoryNames = [
  'Gathering', 'Creatures', UNCLASSIFIED, ...GATHERING.map(disciplineLabel), ...Object.values(CREATURE_TYPES),
  ...Object.keys(CREATURE_TYPES).map((type) => type.replaceAll('-', ' ')),
].map((name) => name.toLowerCase())

export function isLegendCategorySearch(query) {
  return categoryNames.includes(query.trim().toLowerCase())
}

export function legendGroups(sources = [], query = '', { keepKey, matchesRemote = () => false } = {}) {
  const needle = query.trim().toLowerCase()
  const roots = new Map()
  for (const source of sources) {
    const creature = source.discipline === 'loot'
    const rootLabel = creature ? 'Creatures' : 'Gathering'
    const groupKey = creature
      ? (Object.hasOwn(CREATURE_TYPES, source.creatureType) ? source.creatureType : 'unclassified')
      : source.discipline || 'unknown'
    const label = creature ? CREATURE_TYPES[groupKey] || UNCLASSIFIED : disciplineLabel(groupKey)
    const terms = [rootLabel, label, groupKey.replaceAll('-', ' '), source.name, source.icon?.name]
    const matches = !needle || source.sourceKey === keepKey || matchesRemote(source)
      || terms.some((term) => term?.toLowerCase().includes(needle))

    if (!roots.has(rootLabel)) roots.set(rootLabel, new Map())
    const groups = roots.get(rootLabel)
    if (!groups.has(groupKey)) groups.set(groupKey, { key: groupKey, label, sources: [], matches: [] })
    const group = groups.get(groupKey)
    group.sources.push(source)
    if (matches) group.matches.push(source)
  }

  return ['Gathering', 'Creatures'].flatMap((label) => {
    const groups = [...(roots.get(label)?.values() || [])]
      .filter((group) => group.matches.length)
      .sort((a, b) => Number(a.key === 'unclassified') - Number(b.key === 'unclassified') || a.label.localeCompare(b.label))
    return groups.length ? [{
      key: label.toLowerCase(), label, groups,
      matchCount: groups.reduce((count, group) => count + group.matches.length, 0),
      sources: [...roots.get(label).values()].flatMap((group) => group.sources),
    }] : []
  })
}
