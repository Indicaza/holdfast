// Rows other add-ons put on an item's tooltip are about the player, not the
// item: BagBrother (Bagnon) lists which of the player's characters hold it,
// by name. Older Guildweaver versions captured them with the game's lines, so
// they are left out wherever a captured tooltip is read. They are recognised
// by their markup, in any language, with or without its color codes and even
// when the capture cut it short. The add-on (Data/ItemTelemetry.lua) and the
// website's tooltip (frontend wowText.js) apply the same rules.

function plain(value) {
  return typeof value === "string" ? value.replace(/\|c[0-9a-f]{8}|\|r/gi, "").replaceAll("\\", "/").trim() : "";
}

const leftText = (line) => plain(line?.left ?? line?.leftText ?? line?.text);
const rightText = (line) => plain(line?.right ?? line?.rightText);

export function isAddonRow(line) {
  const left = leftText(line);
  const right = rightText(line);
  return /\|Tinterface\/+addons\//i.test(`${left}\n${right}`)
    || /^\|A:(?:raceicon|questlog-questtypeicon-account)/i.test(left)
    // "3|T<bag icon>|t" and "5=3|T<bag icon>|t +2|T...": counts by place.
    // A number before a coin is money, which the game does draw.
    || /^\d+(?:=|\|T(?!interface\/+moneyframe\/))/i.test(right);
}

// "|nTotal: 195" above those rows, whatever the word is.
function isAddonTotal(line) {
  return Boolean(line) && !rightText(line) && /^\|n[^|]*:\s*\d+$/i.test(leftText(line));
}

export function withoutAddonRows(lines) {
  if (!Array.isArray(lines) || !lines.some(isAddonRow)) return Array.isArray(lines) ? lines : [];
  const result = [];
  for (const line of lines) {
    if (!isAddonRow(line)) result.push(line);
    else if (isAddonTotal(result.at(-1))) result.pop();
  }
  while (result.at(-1)?.blank) result.pop();
  return result;
}

// A captured tooltip ({ source, lines, ... }) without those rows.
export function withoutAddonTooltipRows(tooltip) {
  return Array.isArray(tooltip?.lines) ? { ...tooltip, lines: withoutAddonRows(tooltip.lines) } : tooltip;
}
