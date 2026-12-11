import { bossKey, journalMapProps } from './atlasModel.js'
import BossPortrait from './BossPortrait.jsx'
import { useJournalFloor } from './useJournalFloor.js'

// One dungeon's real map: its floors, boss pins and the selected encounter.
// Fully controlled and free of page layout, so it can sit in any panel.
//   floors: [{ floorId, name, wing, imageUrl, width, height, attribution }]
// A floor's `wing` (a dungeon that is not one straight line) heads its group
// of floors in the picker when the shown floors span more than one.
//   pins:   [{ bossKey, name, number, floorId, x, y }] (x, y: 0–1 of the picture)
//   editing: pins can be dragged (onPinPointerDown); draggingKey is the one in
//   hand, shown faint where it was.
export function DungeonMapPanel({ dungeonName = '', floors = [], pins = [], floorId, onFloorChange, selectedKey = '', onSelectPin, empty = null, editing = false, onPinPointerDown, draggingKey = '' }) {
  const floor = floors.find((entry) => entry.floorId === floorId) || floors[0]
  if (!floor) return empty
  const floorName = (entry, index) => entry.name || `Floor ${index + 1}`
  const placed = pins.filter((pin) => pin.floorId === floor.floorId)
  const grouped = new Set(floors.map((entry) => entry.wing || '')).size > 1
  // Consecutive floors of one wing: [{ wing, floors: [[entry, index]] }].
  const groups = floors.reduce((list, entry, index) => {
    const last = list[list.length - 1]
    if (last && last.wing === (entry.wing || '')) last.floors.push([entry, index])
    else list.push({ wing: entry.wing || '', floors: [[entry, index]] })
    return list
  }, [])
  const option = ([entry, index]) => <option key={entry.floorId} value={entry.floorId}>{index + 1}. {floorName(entry, index)}</option>
  return (
    <figure className={`gw-dmap${editing ? ' is-editing' : ''}`} data-floor={floor.floorId}>
      <div className="gw-dmap__stage">
      <div className="gw-dmap__frame" style={{ '--map-ratio': (floor.width || 1002) / (floor.height || 668), aspectRatio: `${floor.width || 1002} / ${floor.height || 668}` }}>
        <img src={floor.imageUrl} alt={`Map of ${floorName(floor, floors.indexOf(floor))}`} draggable="false" />
        {floors.length > 3 ? (
          <label className="gw-dmap__floors gw-dmap__floors--select">
            <span className="gw-dmap__sr">{dungeonName || 'Dungeon'} floor</span>
            <select value={floor.floorId} onChange={(event) => onFloorChange?.(event.target.value)}>
              {grouped
                ? groups.map((group) => <optgroup key={`${group.wing}-${group.floors[0][1]}`} label={group.wing || 'Other'}>{group.floors.map(option)}</optgroup>)
                : groups.flatMap((group) => group.floors).map(option)}
            </select>
          </label>
        ) : floors.length > 1 ? (
          <div className="gw-dmap__floors" role="group" aria-label={`${dungeonName || 'Dungeon'} floors`}>
            {groups.map((group) => [
              grouped && group.wing ? <span key={`wing-${group.floors[0][1]}`} className="gw-dmap__wing">{group.wing}</span> : null,
              ...group.floors.map(([entry, index]) => (
                <button key={entry.floorId} type="button" aria-pressed={entry.floorId === floor.floorId} onClick={() => onFloorChange?.(entry.floorId)}>{floorName(entry, index)}</button>
              )),
            ])}
          </div>
        ) : null}
        {placed.map((pin) => (
          <button key={pin.bossKey} type="button" className={`gw-atlas-floor__marker gw-dmap__pin${pin.bossKey === selectedKey ? ' is-active' : ''}${pin.bossKey === draggingKey ? ' is-lifted' : ''}`}
            style={{ left: `${(pin.x * 100).toFixed(2)}%`, top: `${(pin.y * 100).toFixed(2)}%` }} aria-label={`${pin.name}, boss ${pin.number}, on the map`}
            aria-current={pin.bossKey === selectedKey ? 'true' : undefined} title={pin.name} onClick={() => onSelectPin?.(pin.bossKey)}
            onPointerDown={editing ? (event) => onPinPointerDown?.(event, pin) : undefined}>
            <BossPortrait boss={{ name: pin.name, portraitUrl: pin.portraitUrl }} size={30} />
            <span className="gw-dmap__pin-num" aria-hidden="true">{pin.number}</span>
          </button>
        ))}
        <figcaption className="gw-dmap__credit">
          {floors.length === 1 && floor.name ? `${floor.name}. ` : ''}
          {grouped && floors.length > 3 && floor.wing ? `${floor.wing}. ` : ''}
          {placed.length ? '' : 'No boss is placed on this floor. '}
          {floor.attribution ? `Map: ${floor.attribution}` : ''}
        </figcaption>
      </div>
      </div>
    </figure>
  )
}

// Holds the floor; choosing an encounter turns to the floor its pin is on.
export function JournalMap({ atlas, selectedKey = '', onBoss }) {
  const map = journalMapProps(atlas)
  const [floorId, setFloorId] = useJournalFloor(map, selectedKey)
  if (!map) return null
  const select = (key) => {
    const boss = atlas.bosses.find((entry) => bossKey(entry) === key)
    if (boss) onBoss?.(boss)
  }
  return <DungeonMapPanel dungeonName={atlas.name} floors={map.floors} pins={map.pins} floorId={floorId} onFloorChange={setFloorId} selectedKey={selectedKey} onSelectPin={select} />
}
