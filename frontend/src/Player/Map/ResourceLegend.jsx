import { memo, useId, useLayoutEffect, useRef, useState } from 'react'

import { formatCount } from '../../Intelligence/Farming/farmingModel.js'
import WowIcon from '../../WowAssets/WowIcon.jsx'
import { Icon, Tip } from '../ui.jsx'
import { formatCoords } from './mapModel.js'

export function SourceIcon({ source, size = 18 }) {
  return (
    <WowIcon
      iconFileId={source.icon?.iconFileDataId}
      itemId={source.icon?.itemId}
      label={source.name}
      quality={source.icon?.qualityId}
      size={size}
    />
  )
}

function LegendBranch({ branch, hidden, onGroup, open, onOpen, children }) {
  const id = useId()
  const visibleCount = branch.sources.reduce((count, source) => count + Number(!hidden.has(source.sourceKey)), 0)
  const checked = visibleCount === branch.sources.length
  return (
    <section className="gw-rmap__group">
      <div className="gw-rmap__group-head">
        <label className="gw-rmap__visibility">
          <input
            type="checkbox"
            className="gw-checkbox"
            aria-label={`Show all ${branch.label} on the map`}
            checked={checked}
            ref={(input) => { if (input) input.indeterminate = visibleCount > 0 && !checked }}
            onChange={() => onGroup(branch.sources, !checked)}
          />
        </label>
        <button type="button" className="gw-rmap__group-toggle gw-tactile" aria-expanded={open} aria-controls={id}
          onClick={() => onOpen(!open)}>
          <Icon name="chevron" size={14} />
          <span>{branch.label}</span>
          <small aria-hidden="true">{formatCount(branch.matchCount ?? branch.matches.length)}</small>
        </button>
      </div>
      <div id={id} className="gw-rmap__branch" hidden={!open}>{open ? children : null}</div>
    </section>
  )
}

function ResourceRow({ source, color, shown, selected, onToggle, onSolo, onDetails }) {
  return (
    <li className={shown ? undefined : 'is-off'} data-current={selected || undefined}>
      <label className="gw-rmap__visibility">
        <input type="checkbox" className="gw-checkbox" checked={shown} onChange={() => onToggle(source.sourceKey)} aria-label={`Show ${source.name} on the map`} />
      </label>
      <button type="button" className="gw-rmap__source" onClick={() => onDetails(source.sourceKey)} title={source.name}
        aria-label={`${source.name} details`} aria-current={selected ? 'true' : undefined}>
        <i className="gw-rmap__swatch" style={{ '--swatch': color }} aria-hidden="true" />
        <span className="gw-rmap__source-name">{source.name}</span>
        <small>{formatCount(source.observations)}</small>
      </button>
      {source.zones > 0 ? (
        <button type="button" className="gw-rmap__row-action gw-rmap__row-action--locations gw-tactile" aria-label={`Observed locations for ${source.name}`}
          title={`Observed locations for ${source.name}`} onClick={() => onDetails(source.sourceKey, null, 'locations')}>
          <Icon name="pin" size={15} />
          <span>Locations</span>
        </button>
      ) : null}
      <button type="button" className="gw-rmap__row-action gw-tactile" onClick={() => onSolo(source.sourceKey)}
        title={`Show only ${source.name}`} aria-label={`Show only ${source.name}`}>
        <Icon name="target" size={15} />
      </button>
    </li>
  )
}

export default memo(function ResourceLegend({
  mode, onMode, groups, colors, hidden, onToggle, onSolo, onGroup, onAll, onDetails, query, onQuery, search,
  totalSources, shownSources, spots, spotZone, onSpot, sourcesByKey, unplaced, variant, art, entranceLayer, publicData,
  reveal, visible, loading, creaturesUnavailable,
}) {
  const bodyRef = useRef(null)
  const [preferences, setPreferences] = useState({})
  const [overrides, setOverrides] = useState({})

  function expansion(branch, key, defaultOpen) {
    const containsReveal = reveal && branch.sources.some((source) => source.sourceKey === reveal.key)
    const context = containsReveal ? reveal : search
    return {
      open: context ? (overrides[key]?.context === context ? overrides[key].open : true) : (preferences[key] ?? defaultOpen),
      onOpen: (open) => {
        if (context) setOverrides((current) => ({ ...current, [key]: { context, open } }))
        else setPreferences((current) => ({ ...current, [key]: open }))
      },
    }
  }
  useLayoutEffect(() => {
    const body = bodyRef.current
    const row = body?.querySelector('[data-current]')
    if (!visible || !reveal || !row) return
    function scrollToRow() {
      const area = body.getBoundingClientRect()
      const target = row.getBoundingClientRect()
      if (target.top < area.top || target.bottom > area.bottom) {
        body.scrollTop += target.top - area.top - Math.max(0, (body.clientHeight - row.clientHeight) / 2)
      }
    }
    if (body.clientHeight >= row.clientHeight) {
      scrollToRow()
      return undefined
    }
    const observer = new ResizeObserver(() => {
      if (body.clientHeight < row.clientHeight) return
      scrollToRow()
      observer.disconnect()
    })
    observer.observe(body)
    return () => observer.disconnect()
  }, [groups, reveal, visible])

  if (mode === 'hidden') return null
  // The folded sidebar: one icon per resource, each a toggle.
  if (mode === 'rail') {
    return (
      <aside className="gw-rmap__legend gw-rmap__legend--rail" aria-label="Map legend">
        <ul>
          {groups.flatMap((root) => root.groups.flatMap((group) => group.matches)).map((source) => {
            const on = !hidden.has(source.sourceKey)
            return (
              <li key={source.sourceKey}>
                <Tip label={`${on ? 'Hide' : 'Show'} ${source.name} · ${formatCount(source.observations)}`} side="right">
                  <button
                    type="button"
                    className={on ? undefined : 'is-off'}
                    aria-pressed={on}
                    aria-label={`${on ? 'Hide' : 'Show'} ${source.name}`}
                    style={{ '--swatch': colors.get(source.sourceKey) }}
                    onClick={() => onToggle(source.sourceKey)}
                  >
                    <SourceIcon source={source} size={24} />
                  </button>
                </Tip>
              </li>
            )
          })}
        </ul>
      </aside>
    )
  }
  const docked = mode === 'sidebar'
  const expanded = mode === 'expanded' || docked || mode === 'popover'
  return (
    <aside className={`gw-rmap__legend gw-rmap__legend--${mode}${variant === 'card' ? ' gw-glass' : ''}`} aria-label="Map legend">
      {mode === 'popover' ? null : <header className="gw-rmap__legend-head">
        <div>
          <strong>Resources</strong>
          <span>{shownSources} of {totalSources} shown</span>
        </div>
        {docked ? null : <div className="gw-rmap__legend-tools">
          <Tip label={expanded ? 'Narrow legend' : 'Widen legend'}>
            <button
              type="button"
              className="gw-rmap__icon-btn"
              onClick={() => onMode(expanded ? 'compact' : 'expanded')}
              aria-label={expanded ? 'Narrow the legend' : 'Widen the legend'}
            >
              <Icon name={expanded ? 'shrink' : 'expand'} size={15} />
            </button>
          </Tip>
          <Tip label="Hide legend">
            <button type="button" className="gw-rmap__icon-btn" onClick={() => onMode('hidden')} aria-label="Hide the legend">
              <Icon name="close" size={15} />
            </button>
          </Tip>
        </div>}
      </header>}

      {entranceLayer ? (
        <div className="gw-rmap__legend-entrance">
          <label>
            <input type="checkbox" className="gw-checkbox" checked={entranceLayer.on} onChange={entranceLayer.toggle} />
            <Icon name="dungeon" size={17} />
            <span>Dungeon entrances</span>
            <small>{formatCount(entranceLayer.known)}</small>
          </label>
          {entranceLayer.on && !entranceLayer.known ? <p role="status">No dungeon entrance positions are known yet.</p> : null}
        </div>
      ) : null}

      <label className="gw-rmap__legend-search gw-recessed">
        <Icon name="search" size={14} />
        <input type="search" value={query} onChange={(event) => onQuery(event.target.value)} maxLength={100} placeholder={publicData ? 'Find a resource or drop' : 'Filter resources'} aria-label={publicData ? 'Find a resource or drop' : 'Filter resources'} />
      </label>

      <div className="gw-rmap__legend-actions">
        <button type="button" className="gw-tactile" onClick={() => onAll(true)} disabled={shownSources === totalSources}>Show all</button>
        <button type="button" className="gw-tactile" onClick={() => onAll(false)} disabled={shownSources === 0}>Hide all</button>
      </div>

      <div ref={bodyRef} className="gw-rmap__legend-body">
        {groups.map((root) => (
          <LegendBranch key={root.key} branch={root} hidden={hidden} onGroup={onGroup}
            {...expansion(root, root.key, true)}>
            {root.groups.map((group) => (
              <LegendBranch key={group.key} branch={group} hidden={hidden} onGroup={onGroup}
                {...expansion(group, `${root.key}:${group.key}`, root.key === 'gathering' && group.sources.length <= 5)}>
                <ul>
                  {group.matches.map((source) => (
                    <ResourceRow key={source.sourceKey} source={source} color={colors.get(source.sourceKey)}
                      shown={!hidden.has(source.sourceKey)} selected={reveal?.key === source.sourceKey}
                      onToggle={onToggle} onSolo={onSolo} onDetails={onDetails} />
                  ))}
                </ul>
              </LegendBranch>
            ))}
            {root.key === 'creatures' ? <p className="gw-rmap__legend-note">Creature types use reference data where matched. Locations are approximate.</p> : null}
          </LegendBranch>
        ))}
        {loading ? <p className="gw-rmap__legend-empty" role="status">Loading resources…</p> : null}
        {!loading && !groups.length ? <p className="gw-rmap__legend-empty" role="status">{search ? 'No resources match.' : 'No resources available.'}</p> : null}
        {creaturesUnavailable ? <p className="gw-rmap__legend-note" role="status">Creature observations could not load.</p> : null}

        {expanded && spotZone ? (
          <section className="gw-rmap__spots" aria-label={`Busiest spots in ${spotZone.name}`}>
            <h3>Busiest in {spotZone.name}</h3>
            {spots.length ? (
              <ol>
                {spots.map((spot, index) => {
                  const source = sourcesByKey.get(spot.sourceKey)
                  return (
                    <li key={`${spot.sourceKey}-${index}`}>
                      <button type="button" onClick={() => onSpot(spot)}>
                        <span className="gw-rmap__spot-rank">{index + 1}</span>
                        <i className="gw-rmap__swatch" style={{ '--swatch': colors.get(spot.sourceKey) }} aria-hidden="true" />
                        <span className="gw-rmap__spot-name">{source?.name || 'Unknown'}</span>
                        <code>{formatCoords(spot.x, spot.y)}</code>
                        <small>{formatCount(spot.observations)}</small>
                      </button>
                    </li>
                  )
                })}
              </ol>
            ) : <p className="gw-rmap__legend-empty">Nothing shown here.</p>}
          </section>
        ) : null}

        {expanded && unplaced ? (
          <p className="gw-rmap__legend-note">{formatCount(unplaced)} gathers are in zones the atlas does not draw yet.</p>
        ) : null}
        {variant === 'card' || art ? null : (
          <p className="gw-rmap__legend-note">A drawn atlas in the game&rsquo;s own zone layout. Coordinates match the in-game map.</p>
        )}
      </div>
    </aside>
  )
})
