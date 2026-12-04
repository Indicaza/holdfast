import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { navigate } from '../../Navigation/navigation.js'
import { formatRunDuration } from '../dungeonRunModel.js'
import { relativeTime } from '../playerModel.js'
import { EmptyState, ErrorState, Icon, SkeletonRows } from '../ui.jsx'
import {
  advancedFilterCount,
  cardModel,
  countsOf,
  dungeonItems,
  entryKey,
  exploreHref,
  exploreOptions,
  filterDungeons,
  FIT_COPY,
  fitText,
  gearTargets,
  groupByKind,
  levelFit,
  loadFailureDetail,
  readAtlasQuery,
  recommendDungeon,
  runHistory,
  wishlistTargets,
} from './atlasModel.js'
import PlanMyGear from './PlanMyGear.jsx'
import { usePublicData } from '../../Api/publicData.js'
import { useCardPointer } from './cardPointer.js'
import { useJournalCharacter } from './useJournalCharacter.js'
import { useDungeonDetails, useDungeonList, useDungeonRuns, useWishlist } from './useAtlasData.js'

// How many dungeons' details the cards load to count usable gear.
const DETAIL_BUDGET = 12
import './DungeonAtlas.css'

function runLine(history) {
  if (!history) return 'Not run yet'
  const parts = [`Run ${history.count}×`]
  if (history.bestSeconds) parts.push(`best ${formatRunDuration(history.bestSeconds)}`)
  if (history.lastStartedAt) parts.push(`last ${relativeTime(new Date(history.lastStartedAt * 1000).toISOString())}`)
  return parts.join(' · ')
}

// "15–28" for the art's corner badge.
function levelBadge(text) {
  return String(text || '').replace(/^(Levels?|Up to level) /, (match) => (match.startsWith('Up') ? '≤ ' : ''))
}

// The card a dungeon opens from, remembered while its page is open so Back
// lands on it again: the scroll position and the card to focus.
let returnTo = null

function DungeonCard({ card, character, href, gear = null, history, historyKnown = false, recommendation = null }) {
  const fit = card.fit && character ? card.fit : null
  const wanted = character ? card.wishlistDrops : 0
  const recommended = Boolean(recommendation?.recommended)
  const reasons = recommended ? recommendation.reasons.join(' · ') : undefined
  const loot = card.itemCount ? { label: 'Observed loot', title: `${card.itemCount} observed drops` }
    : card.referenceLootCount ? { label: 'Reference loot', title: `${card.referenceLootCount} reference drops` } : null
  const art = card.artworkUrl ? { backgroundImage: `url("${card.artworkUrl}")`, ...(card.artPosition ? { backgroundPosition: card.artPosition } : {}) } : undefined
  return (
    <li className="gw-atlas-card" data-dungeon={card.id}>
      <a className="gw-atlas-card__link" href={href} onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
        returnTo = { id: String(card.id), scrollY: window.scrollY }
      }} aria-description={reasons}
        aria-label={`${card.name}${card.levels ? `, ${card.levels}` : ''}${card.zone ? `, ${card.zone}` : ''}${recommended ? ', recommended' : ''}`}>
        <span className="gw-atlas-card__surface gw-glass">
          <span className={`gw-atlas-card__art${art ? '' : ` gw-atlas-card__art--blank gw-atlas-card__art--${card.artFallback}`}`} style={art} aria-hidden="true">
            {art ? null : card.artFallback === 'forever'
              ? <span className="gw-atlas-card__forever">WoW <b>Forever</b></span>
              : <img className="gw-atlas-card__skull" src="/wow-art/boss-skull.png" alt="" width="40" height="40" />}
            {card.levels ? <span className="gw-atlas-card__levels">{levelBadge(card.levels)}</span> : null}
            {card.kind === 'raid' ? <span className="gw-atlas-card__kind">Raid</span> : null}
          </span>
          <span className="gw-atlas-card__body">
            <strong className="gw-atlas-card__name">{card.name}</strong>
            {card.zone ? <span className="gw-atlas-card__zone">{card.zone}</span> : null}
            {card.subtitle ? <span className="gw-muted gw-atlas-card__subtitle">{card.subtitle}</span> : null}
            {recommended || fit || wanted || gear?.gear ? (
              <span className="gw-atlas-card__rewards">
                {recommended ? <span className="gw-atlas-card__recommendation" title={reasons}><Icon name="check" size={13} /> Recommended</span> : null}
                {fit && (!recommended || fit !== 'fit') ? <span className={`gw-tag gw-tag--${FIT_COPY[fit].tone}`}>{fitText(fit, character)}</span> : null}
                {wanted ? <span className="gw-atlas-card__wish"><Icon name="loot" size={13} /> {wanted} wishlist drop{wanted === 1 ? '' : 's'}</span> : null}
                {gear?.gear ? <span className="gw-atlas-card__gear" title={gear.rewards ? `${gear.rewards} from quest rewards` : undefined}>{gear.gear} usable drop{gear.gear === 1 ? '' : 's'}</span> : null}
              </span>
            ) : null}
            {character && historyKnown || card.bossCount || loot ? (
              <span className="gw-atlas-card__foot">
                {character && historyKnown ? <span>{runLine(history)}</span> : null}
                {card.bossCount ? <span>{card.bossCount} boss{card.bossCount === 1 ? '' : 'es'}</span> : null}
                {loot ? <span className="gw-atlas-card__loot" title={loot.title}>{loot.label}</span> : null}
              </span>
            ) : null}
          </span>
        </span>
      </a>
    </li>
  )
}

const KIND_CHOICES = Object.freeze([['', 'All'], ['dungeon', 'Dungeons'], ['raid', 'Raids']])

// The secondary filters, behind one button with a count of those on.
function MoreFilters({ filters, options, character, set, recommendedCount = 0 }) {
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  const count = advancedFilterCount(filters)
  useEffect(() => {
    if (!open) return undefined
    const away = (event) => { if (root.current && !root.current.contains(event.target)) setOpen(false) }
    const escape = (event) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      root.current?.querySelector('.gw-atlas-filters__toggle')?.focus()
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  const hasAny = options.levels || options.zones.length || options.slots.length || character
  if (!hasAny) return null
  return (
    <div className="gw-atlas-filters__more" ref={root}>
      <button type="button" className={`gw-btn gw-btn--sm gw-tactile gw-atlas-filters__toggle${count ? ' is-active' : ''}`} aria-expanded={open} aria-controls="gw-atlas-more-filters" onClick={() => setOpen((value) => !value)}>
        <Icon name="layers" size={14} /> Filters{count ? <span className="gw-atlas-filters__badge" aria-label={`${count} active`}>{count}</span> : null}
      </button>
      <div id="gw-atlas-more-filters" className="gw-atlas-filters__pop gw-glass" role="group" aria-label="More filters" hidden={!open}>
        {options.levels ? (
          <fieldset className={`gw-filter gw-recessed gw-atlas-filters__levels${filters.lmin || filters.lmax ? ' is-active' : ''}`}>
            <legend>Levels</legend>
            <input type="number" min="1" max="80" inputMode="numeric" value={filters.lmin} placeholder="min" aria-label="Lowest level" onChange={set('lmin')} />
            <span aria-hidden="true">–</span>
            <input type="number" min="1" max="80" inputMode="numeric" value={filters.lmax} placeholder="max" aria-label="Highest level" onChange={set('lmax')} />
          </fieldset>
        ) : null}
        {options.zones.length ? (
          <label className={`gw-filter gw-recessed${filters.zone ? ' is-active' : ''}`}>
            <span>Zone</span>
            <select value={filters.zone} onChange={set('zone')}>
              <option value="">Any</option>
              {options.zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
            </select>
          </label>
        ) : null}
        {options.slots.length ? (
          <label className={`gw-filter gw-recessed${filters.lootSlot ? ' is-active' : ''}`}>
            <span>Loot slot</span>
            <select value={filters.lootSlot} onChange={set('lootSlot')}>
              <option value="">Any</option>
              {options.slots.map((slot) => <option key={slot} value={slot}>{slot}</option>)}
            </select>
          </label>
        ) : null}
        {character ? (
          <>
            <label className="gw-loot__check gw-atlas-filters__rec"><input className="gw-checkbox" type="checkbox" checked={Boolean(filters.rec)} onChange={set('rec')} /> Recommended for {character.name} ({recommendedCount})</label>
            <label className="gw-loot__check"><input className="gw-checkbox" type="checkbox" checked={Boolean(filters.wish)} onChange={set('wish')} /> Has {character.name}'s wishlist drops</label>
            {options.levels ? <label className="gw-loot__check"><input className="gw-checkbox" type="checkbox" checked={Boolean(filters.fit)} onChange={set('fit')} /> Right level for {character.name}</label> : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function Filters({ filters, options, character, onChange, recommendedCount = 0, children }) {
  const set = (key) => (event) => onChange({ ...filters, [key]: event.target.type === 'checkbox' ? (event.target.checked ? '1' : '') : event.target.value })
  // The search box keeps its own text while typing; the URL follows.
  const [text, setText] = useState(filters.find)
  const [synced, setSynced] = useState(filters.find)
  if (filters.find !== synced) {
    setSynced(filters.find)
    if (filters.find !== text.trim()) setText(filters.find)
  }
  useEffect(() => {
    if (text.trim() === filters.find) return undefined
    const timer = setTimeout(() => onChange({ ...filters, find: text.trim() }), 200)
    return () => clearTimeout(timer)
  }, [text, filters, onChange])
  const active = Boolean(text.trim()) || Object.values(filters).some(Boolean)
  return (
    <div className="gw-atlas-filters" role="group" aria-label="Filter dungeons">
      <label className={`gw-filter gw-recessed gw-atlas-filters__search${filters.find ? ' is-active' : ''}`}>
        <Icon name="search" size={14} />
        <span className="gw-sr-only">Search</span>
        <input type="search" value={text} placeholder="Search dungeons or zones" aria-label="Search dungeons" onChange={(event) => setText(event.target.value)} />
      </label>
      <div className="gw-seg gw-atlas-filters__kind" role="group" aria-label="Instance type">
        {KIND_CHOICES.map(([value, label]) => (
          <button key={value || 'all'} type="button" className="gw-tactile" aria-pressed={filters.kind === value} onClick={() => onChange({ ...filters, kind: value })}>{label}</button>
        ))}
      </div>
      <MoreFilters filters={filters} options={options} character={character} set={set} recommendedCount={recommendedCount} />
      {children}
      {active ? <button type="button" className="gw-btn gw-btn--sm gw-btn--ghost gw-tactile gw-atlas-filters__clear" onClick={() => { setText(''); onChange({}) }}>Clear</button> : null}
    </div>
  )
}

function CardSection({ title, count, children }) {
  const id = `gw-atlas-section-${title.toLowerCase()}`
  return (
    <section className="gw-atlas-section" aria-labelledby={id}>
      <h2 className="gw-atlas-section__title" id={id}>{title} <span className="gw-atlas-section__count">{count}</span></h2>
      <ul className="gw-atlas-grid">{children}</ul>
    </section>
  )
}

// Explore: every dungeon the catalog knows, as a searchable grid of cards.
export default function DungeonExplore({ server, queryString = '', characters = [] }) {
  const guest = usePublicData()
  const query = useMemo(() => readAtlasQuery(queryString), [queryString])
  const { character } = useJournalCharacter(characters, server, query.character)
  const list = useDungeonList()
  useEffect(() => {
    if (list.status === 'error' || list.status === 'missing') console.error('The dungeon list could not be loaded', list.error)
  }, [list.status, list.error])
  const wishlist = useWishlist(character?.id || '')
  const runs = useDungeonRuns({ server, character: character?.id || '', enabled: Boolean(character) })
  const [planning, setPlanning] = useState(false)
  const wishCounts = useMemo(() => countsOf(wishlistTargets(wishlist.data?.items || [], list.dungeons)), [wishlist.data, list.dungeons])
  const history = useMemo(() => runHistory(runs.data?.runs || []), [runs.data])
  // Details of the dungeons that matter to the character (their level, or
  // their wishlist), to count the gear they can use. Bounded.
  const candidates = useMemo(() => (character ? list.dungeons
    .filter((dungeon) => levelFit(dungeon.atlas, character) === 'fit' || wishCounts.get(entryKey(dungeon)) > 0)
    .map(entryKey).slice(0, DETAIL_BUDGET) : []), [list.dungeons, character, wishCounts])
  const details = useDungeonDetails(candidates)
  const gear = useMemo(() => {
    const counts = new Map()
    if (!character) return counts
    for (const id of candidates) {
      const detail = details.get(id)
      if (!detail) continue
      const targets = gearTargets(dungeonItems(detail), character, detail.atlas)
      counts.set(id, { gear: targets.length, rewards: targets.filter((row) => row.sourceKind === 'quest').length })
    }
    return counts
  }, [candidates, details, character])
  const recommendations = useMemo(() => new Map(list.dungeons.map((dungeon) => [entryKey(dungeon),
    recommendDungeon(dungeon, { character, wishCount: wishCounts.get(entryKey(dungeon)) || 0, usable: gear.get(entryKey(dungeon))?.gear ?? null })])), [list.dungeons, character, wishCounts, gear])
  const recommendedCount = useMemo(() => [...recommendations.values()].filter((entry) => entry.recommended).length, [recommendations])
  const options = useMemo(() => exploreOptions(list.dungeons), [list.dungeons])
  const shown = useMemo(() => filterDungeons(list.dungeons, query.filters, { character, wishCounts, recommendations }), [list.dungeons, query.filters, character, wishCounts, recommendations])
  const groups = useMemo(() => groupByKind(shown), [shown])
  const pointer = useCardPointer('.gw-atlas-card__link')

  // Back from a dungeon's page: the grid where it was, focus on its card.
  const listReady = list.status !== 'loading' && list.dungeons.length > 0
  useLayoutEffect(() => {
    if (!returnTo || !listReady || query.open) return
    const target = returnTo
    returnTo = null
    window.scrollTo(0, target.scrollY)
    const link = document.querySelector(`.gw-atlas-card[data-dungeon="${target.id}"] .gw-atlas-card__link`)
    link?.focus({ preventScroll: true })
  }, [listReady, query.open])

  // Only a deep link's character is carried in the URL; otherwise the
  // shell's active character is used, so the sidebar choice is never pinned.
  const characterId = query.character
  const go = useCallback((next) => navigate(exploreHref({ server, character: characterId, filters: query.filters, open: query.open, section: query.section, boss: query.boss, ...next }),
    { preserveScroll: true, replace: true }), [server, characterId, query])
  const setFilters = useCallback((filters) => go({ filters }), [go])

  if (list.status === 'loading') return <SkeletonRows rows={6} label="Loading dungeons" />
  if (list.status === 'error' || list.status === 'missing') {
    return <ErrorState onRetry={list.reload}>The dungeon list could not be loaded{loadFailureDetail(list.error)}.</ErrorState>
  }

  return (
    <div className="gw-stack gw-atlas">
      {list.degraded.length ? (
        <p className="gw-callout gw-callout--warning" role="note">Observed loot could not be loaded right now: showing reference data only.</p>
      ) : null}
      {list.fixtures ? <p className="gw-callout gw-callout--warning" role="note">Development fixture data is merged in (?atlasFixtures=1). Not real game data.</p> : null}
      <div className="gw-atlas__bar">
        <Filters filters={query.filters} options={options} character={character} onChange={setFilters} recommendedCount={recommendedCount}>
          {!guest ? <button type="button" className="gw-btn gw-btn--sm gw-tactile gw-atlas-filters__plan" aria-label="Plan my gear" title="Plan my gear" disabled={!character} aria-expanded={planning} onClick={() => setPlanning((open) => !open)}>
            <Icon name="sparkle" size={14} /> <span className="gw-atlas-filters__label">Plan my gear</span>
          </button> : null}
        </Filters>
      </div>
      {planning && character ? (
        <PlanMyGear character={character} dungeons={list.dungeons} onClose={() => setPlanning(false)} onImported={(next) => { if (next) wishlist.mutate(next) }} />
      ) : null}
      {!list.dungeons.length ? (
        <EmptyState title="No dungeons in the catalog yet." icon="dungeon">
          Dungeons appear once players loot them with Guildweaver running: run one, then <kbd>/reload</kbd> or log out.
        </EmptyState>
      ) : !shown.length ? (
        <EmptyState title="No dungeons match these filters." icon="dungeon" action={<button type="button" className="gw-btn gw-btn--sm gw-tactile" onClick={() => setFilters({})}>Clear filters</button>} />
      ) : (
        <div className="gw-stack gw-atlas__results" {...pointer}>
          {/* The section headings count what shows; a match count only while narrowing. */}
          {Object.values(query.filters).some(Boolean) ? <p className="gw-muted gw-atlas__count" role="status">{shown.length} of {list.dungeons.length} match</p> : null}
          {[['Dungeons', groups.dungeons], ['Raids', groups.raids]].filter(([, entries]) => entries.length).map(([title, entries]) => (
            <CardSection key={title} title={title} count={entries.length}>
              {entries.map((dungeon) => <DungeonCard key={entryKey(dungeon)} card={cardModel(dungeon, { character, wishCounts })} character={character}
                gear={gear.get(entryKey(dungeon)) || null} history={history.get(dungeon)} historyKnown={runs.status === 'ready'}
                recommendation={recommendations.get(entryKey(dungeon))}
                href={exploreHref({ server, character: characterId, filters: query.filters, open: entryKey(dungeon) })} />)}
            </CardSection>
          ))}
        </div>
      )}
    </div>
  )
}
