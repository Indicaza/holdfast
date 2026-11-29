// The three inputs of every Auction House ingestion decision, read fresh
// each time (one small app_meta read each): the administrator's controls,
// the archive hold and the storage controller's gate. Anything unreadable
// is treated as closed.

import { readArchiveIngestionGate } from "../Archive/ingestionGate.js";
import { readMarketArchiveHold } from "./marketArchiveHold.js";
import { ingestionDecision } from "./marketIngestionPolicy.js";
import { readMarketIngestionControls } from "./marketRepository.js";

export function readMarketIngestionState() {
  let controls = null;
  let hold = null;
  let gate = null;
  try { controls = readMarketIngestionControls(); } catch { controls = null; }
  try { hold = readMarketArchiveHold(); } catch { hold = { unreadable: true }; }
  try { gate = readArchiveIngestionGate(); } catch { gate = null; }
  return { controls, hold, gate };
}

// Whether `source` ("blizzard" or "addon") may ingest now, for one market
// or (marketKey undefined) for the source as a whole.
export function marketIngestionDecision(source, options = {}, state = readMarketIngestionState()) {
  return ingestionDecision(state, source, options);
}
