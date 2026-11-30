import { wowSegments } from './wowText.js'

// Text as the game wrote it, drawn the way the game draws it: its colors and
// coins, and none of its markup.
export function WowText({ text }) {
  return wowSegments(text).map((part, index) => {
    if (part.coin) return <img key={index} className="wow-text__coin" src={`/inventory-art/coin-${part.coin}.webp`} alt={` ${part.coin}`} width="13" height="13" />
    return part.color ? <span key={index} style={{ color: part.color }}>{part.text}</span> : part.text
  })
}
