// Owned by feat/storage-controller. The storage controller's decision about
// Auction House ingestion, combined by callers with the administrator's
// controls (readMarketIngestionControls) and the archive hold: ingestion runs
// only where all of them allow it. The gate can only restrict ingestion; it
// never enables what an administrator turned off.
//
// Until the controller lands, the gate is open and changes nothing.
export function readArchiveIngestionGate() {
  return { blizzard: true, addon: true, throttle: 1, state: "normal", reason: "controller_not_installed" };
}
