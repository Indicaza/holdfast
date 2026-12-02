import { useEffect, useMemo, useState } from 'react'

import { ItemDetailCard, ItemIcon } from '../WowAssets/WowIcon.jsx'
import { raceScene } from './characterArt.js'
import { GameTooltipHover } from './GameTooltip.jsx'
import { averageEquippedItemLevel, canonicalEquipmentSlot, equipmentSlotKey } from './model.js'
import './CharacterArmoryV2.css'

const leftSlots = ['HEAD', 'NECK', 'SHOULDER', 'BACK', 'CHEST', 'SHIRT', 'TABARD', 'WRIST']
const rightSlots = ['HANDS', 'WAIST', 'LEGS', 'FEET', 'FINGER1', 'FINGER2', 'TRINKET1', 'TRINKET2']
// The bottom row as Classic draws it: main hand, off hand, ranged (bows,
// guns, crossbows, wands, thrown weapons and relics), then ammo.
const weaponSlots = ['MAINHAND', 'OFFHAND', 'RANGED', 'AMMO']
const allSlots = [...leftSlots, ...rightSlots, ...weaponSlots]

// The game's empty slot art (Interface/PaperDoll/UI-PaperDoll-Slot-*). The
// back slot borrows the chest outline, as it does in game (BackSlot's texture
// is UI-PaperDoll-Slot-Chest). No ammo art is shipped, so an empty ammo slot
// shows the generic marker.
const EMPTY_SLOT_ART = {
  HEAD: 'head', NECK: 'neck', SHOULDER: 'shoulder', BACK: 'chest', CHEST: 'chest', SHIRT: 'shirt', TABARD: 'tabard', WRIST: 'wrists',
  HANDS: 'hands', WAIST: 'waist', LEGS: 'legs', FEET: 'feet', FINGER1: 'finger', FINGER2: 'rfinger', TRINKET1: 'trinket', TRINKET2: 'trinket',
  MAINHAND: 'mainhand', OFFHAND: 'secondaryhand', RANGED: 'ranged',
}


function slotLabel(value) {
  const labels = {
    HEAD: 'Head', NECK: 'Neck', SHOULDER: 'Shoulder', BACK: 'Back', CHEST: 'Chest', SHIRT: 'Shirt', TABARD: 'Tabard', WRIST: 'Wrist',
    HANDS: 'Hands', WAIST: 'Waist', LEGS: 'Legs', FEET: 'Feet', FINGER1: 'Finger 1', FINGER2: 'Finger 2', TRINKET1: 'Trinket 1', TRINKET2: 'Trinket 2',
    MAINHAND: 'Main Hand', OFFHAND: 'Off Hand', RANGED: 'Ranged', AMMO: 'Ammo',
  }
  const key = canonicalEquipmentSlot(value)
  return labels[key] || String(value || 'Slot')
}

function classKey(value) {
  return String(value || 'adventurer').toLowerCase().replace(/[^a-z]+/g, '-')
}

function EquipmentSlot({ item, slot, active, onSelect, tooltipSide = 'right', iconSize = 48, sheet = false }) {
  const quality = Number(item?.quality ?? item?.qualityId) || 0
  const button = (
    <button
      type="button"
      className={`paper-doll__slot${sheet ? ' paper-doll__slot--sheet' : ''}${item ? ` paper-doll__slot--filled paper-doll__slot--quality-${quality}` : ''}${active ? ' paper-doll__slot--active' : ''}`}
      onClick={() => item && onSelect(item)}
      disabled={!item}
      title={item ? undefined : slotLabel(slot)}
      aria-label={item ? `${slotLabel(slot)}: ${item.name || `item ${item.itemId || ''}`}` : `${slotLabel(slot)} empty`}
    >
      {item ? <ItemIcon item={item} size={iconSize} /> : (
        <span className="paper-doll__empty-icon" aria-hidden="true">
          {EMPTY_SLOT_ART[canonicalEquipmentSlot(slot)] ? <img src={`/armory-art/slot-${EMPTY_SLOT_ART[canonicalEquipmentSlot(slot)]}.webp`} alt="" /> : '◇'}
        </span>
      )}
      {!sheet ? (
        <span className="paper-doll__slot-copy">
          <small>{slotLabel(slot)}</small>
          <strong className={item ? `item-quality-${quality}` : ''}>{item?.name || 'Empty'}</strong>
          {item?.itemLevel ? <em>ilvl {item.itemLevel}</em> : null}
        </span>
      ) : null}
    </button>
  )

  return item ? <GameTooltipHover item={item} side={tooltipSide}>{button}</GameTooltipHover> : button
}

function GearSummary({ equipment, className, race }) {
  const average = averageEquippedItemLevel(equipment)
  const notable = equipment.filter((item) => Number(item?.quality) >= 3).length

  return (
    <div className="paper-doll__figure" data-class={classKey(className)}>
      <span className="paper-doll__crest" aria-hidden="true">✦</span>
      <strong>{className || 'Adventurer'}</strong>
      <span>{race || 'Character'}</span>
      <div className="paper-doll__gear-summary">
        <div><b>{equipment.length}</b><small>equipped</small></div>
        <div><b>{average ?? '—'}</b><small>avg ilvl</small></div>
        <div><b>{notable}</b><small>rare+</small></div>
      </div>
    </div>
  )
}

export default function EquipmentPaperDoll({
  equipment = [],
  className = '',
  race = '',
  showDetail = true,
  selectOnLoad = true,
  compactDetail = false,
  compact = false,
  variant = 'default',
}) {
  const bySlot = useMemo(() => {
    const result = new Map()
    for (const item of equipment) {
      const key = item && equipmentSlotKey(item)
      if (key) result.set(key, item)
    }
    return result
  }, [equipment])
  const orderedEquipment = useMemo(
    () => allSlots.map((slot) => bySlot.get(slot)).filter(Boolean),
    [bySlot],
  )
  const [active, setActive] = useState(selectOnLoad ? orderedEquipment[0] || null : null)
  const sheet = variant === 'sheet'
  const iconSize = sheet ? 44 : compact ? 40 : 48

  useEffect(() => {
    setActive(selectOnLoad ? orderedEquipment[0] || null : null)
  }, [orderedEquipment, selectOnLoad])

  const slotProps = (slot, tooltipSide) => ({
    slot,
    item: bySlot.get(slot),
    active: active === bySlot.get(slot),
    onSelect: setActive,
    tooltipSide,
    iconSize,
    sheet,
  })

  return (
    <div className={`paper-doll${showDetail ? '' : ' paper-doll--layout-only'}${compact ? ' paper-doll--compact' : ''}${sheet ? ' paper-doll--sheet' : ''}`}>
      <div className="paper-doll__layout">
        <div className="paper-doll__column paper-doll__column--left">
          {leftSlots.map((slot) => <EquipmentSlot key={slot} {...slotProps(slot, 'right')} />)}
        </div>
        {sheet ? (
          <div
            className="paper-doll__figure paper-doll__figure--empty"
            style={raceScene(race) ? { '--paper-doll-scene': `url("${raceScene(race)}")` } : undefined}
            aria-hidden="true"
          />
        ) : <GearSummary equipment={equipment} className={className} race={race} />}
        <div className="paper-doll__column paper-doll__column--right">
          {rightSlots.map((slot) => <EquipmentSlot key={slot} {...slotProps(slot, 'left')} />)}
        </div>
        <div className="paper-doll__weapons">
          {weaponSlots.map((slot) => <EquipmentSlot key={slot} {...slotProps(slot, 'top')} />)}
        </div>
      </div>
      {!sheet && showDetail && active ? <ItemDetailCard item={active} compact={compactDetail} /> : null}
    </div>
  )
}
