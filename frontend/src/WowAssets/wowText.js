// Reading text as the game client wrote it: its "|" escape sequences become
// plain runs of text, colors and coins, and none of the markup is left to
// show. Captured text may be cut short anywhere, so a sequence that never
// ends is dropped rather than shown. Pure, so it can be unit tested.

// Longer than any line the game draws; only broken text reaches it.
export const MAX_WOW_TEXT = 1200
export const MAX_TOOLTIP_LINES = 60

const NAMED_COLORS = {
  IQ0: '#9d9d9d', IQ1: '#ffffff', IQ2: '#1eff00', IQ3: '#0070dd', IQ4: '#a335ee', IQ5: '#ff8000', IQ6: '#e6cc80', IQ7: '#00ccff',
  WHITE_FONT_COLOR: '#ffffff', HIGHLIGHT_FONT_COLOR: '#ffffff', NORMAL_FONT_COLOR: '#ffd100', GREEN_FONT_COLOR: '#19ff19',
  RED_FONT_COLOR: '#ff2020', GRAY_FONT_COLOR: '#808080', LIGHTGRAY_FONT_COLOR: '#c0c0c0',
}

const COIN = /moneyframe[\\/]+ui-(gold|silver|copper)icon/i

// Sequences with a fixed shape, tried in order at each "|". What each one
// leaves behind is decided in segments(). [^|] keeps a broken one from
// swallowing the sequences after it.
const SEQUENCE = new RegExp([
  String.raw`\|\|`,
  String.raw`\|[cC](?<hex>[0-9a-fA-F]{8})`,
  String.raw`\|cn(?<named>[A-Za-z0-9_]+):`,
  String.raw`\|[cC][0-9a-fA-F]{0,7}`,
  String.raw`\|(?<reset>[rR])`,
  String.raw`\|(?<newline>[nN])`,
  String.raw`\|T(?<texture>[^|\n]*)(?:\|t)?`,
  String.raw`\|A[^|\n]*(?:\|a)?`,
  String.raw`\|K[^|\n]*(?:\|k)?`,
  String.raw`\|H[^|\n]*(?:\|h)?`,
  String.raw`\|4(?<forms>[^;|\n]*:[^;|\n]*);`,
  // A line break written out as "\n" (text escaped once too often).
  String.raw`(?<escapedNewline>\\n)`,
  String.raw`\|[htakwW]`,
  String.raw`\|$`,
].join('|'), 'g')

function plural(forms, before) {
  const options = forms.split(':')
  const number = Number(/(\d+(?:\.\d+)?)\D*$/.exec(before)?.[1])
  return number === 1 ? options[0] : options.at(-1)
}

// [{ text, color? } | { coin: 'gold' | 'silver' | 'copper' }], in order.
export function wowSegments(value) {
  const source = String(value ?? '').slice(0, MAX_WOW_TEXT).replace(/\r\n?/g, '\n')
  const result = []
  const colors = []
  let written = ''
  const write = (text) => {
    if (!text) return
    written += text
    const color = colors.at(-1)
    const last = result.at(-1)
    if (last && last.text !== undefined && last.color === color) last.text += text
    else result.push(color ? { text, color } : { text })
  }

  let position = 0
  for (const match of source.matchAll(SEQUENCE)) {
    write(source.slice(position, match.index))
    position = match.index + match[0].length
    const { hex, named, reset, newline, escapedNewline, texture, forms } = match.groups
    if (match[0] === '||') write('|')
    else if (hex) colors.push(`#${hex.slice(2).toLowerCase()}`)
    else if (named) colors.push(NAMED_COLORS[named])
    else if (reset) colors.pop()
    else if (newline || escapedNewline) write('\n')
    else if (forms !== undefined) write(plural(forms, written))
    else if (texture !== undefined && match[0].endsWith('|t')) {
      const coin = COIN.exec(texture)?.[1]
      if (coin) result.push({ coin: coin.toLowerCase() })
    }
  }
  write(source.slice(position))
  return result
}

// The same text with no markup, for searching, comparing and labels.
export function plainWowText(value) {
  return wowSegments(value).map((part) => part.text ?? '').join('').trim()
}

// Rows other add-ons put on the tooltip (BagBrother's list of which of the
// player's characters hold the item): the backend's Items/tooltipRows.js
// says how they are told apart and leaves them out too. Kept in step with it.
function plainColors(value) {
  return typeof value === 'string' ? value.replace(/\|c[0-9a-f]{8}|\|r/gi, '').replaceAll('\\', '/').trim() : ''
}

function isAddonRow({ left, right }) {
  const name = plainColors(left)
  const counts = plainColors(right)
  return /\|Tinterface\/+addons\//i.test(`${name}\n${counts}`)
    || /^\|A:(?:raceicon|questlog-questtypeicon-account)/i.test(name)
    || /^\d+(?:=|\|T(?!interface\/+moneyframe\/))/i.test(counts)
}

function isAddonTotal(line) {
  return Boolean(line) && !line.right && /^\|n[^|]*:\s*\d+$/i.test(plainColors(line.left))
}

// A sell price whose coins were cut off would show the wrong amount: the
// item's own price takes its place.
function isCutSellPrice(line) {
  return /^sell\s+price\s*:/i.test(String(line.left)) && /\|T(?:(?!\|t).)*$/.test(String(line.left))
}

// What the client draws while it still waits for the server to send an
// item's data. A tooltip showing it describes nothing yet (the backend's
// Items/tooltipRows.js and the add-on refuse it too).
const RETRIEVING = /retrieving item information/i

function awaitsItemData(source) {
  return source.some((value) => {
    const entry = typeof value === 'string' ? { left: value } : value && typeof value === 'object' ? value : {}
    return [entry.left, entry.leftText, entry.text, entry.right, entry.rightText]
      .some((text) => typeof text === 'string' && RETRIEVING.test(plainWowText(text)))
  })
}

// An item's captured tooltip lines in one shape ({ left, right, leftColor,
// rightColor, offset, blank, sellPrice }), their text still as the game
// wrote it (see WowText), without empty or other add-ons' rows. None at all
// for a render still waiting for the item's data: the item shows as not
// described yet, never with the client's placeholder.
export function wowTooltipLines(source) {
  const result = []
  if (!Array.isArray(source) || awaitsItemData(source)) return result
  for (const value of source) {
    const entry = typeof value === 'string' ? { left: value } : value && typeof value === 'object' ? value : {}
    const line = {
      ...entry,
      left: entry.left ?? entry.leftText ?? entry.text ?? '',
      right: entry.right ?? entry.rightText ?? '',
      leftColor: entry.leftColor ?? entry.color,
    }
    if (isAddonRow(line)) {
      if (isAddonTotal(result.at(-1))) result.pop()
      while (result.at(-1)?.blank) result.pop()
      continue
    }
    if (isCutSellPrice(line)) result.push({ sellPrice: true })
    else if (line.blank || line.sellPrice || hasContent(line.left) || hasContent(line.right)) result.push(line)
  }
  return result.slice(0, MAX_TOOLTIP_LINES)
}

function hasContent(value) {
  return wowSegments(value).some((part) => part.coin || part.text.trim())
}
