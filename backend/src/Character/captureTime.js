// Capture times come from the player's computer, so they order uploads but
// cannot be trusted to be in the past. One later than its upload's receipt
// (beyond ordinary clock differences) is wrong, and would outrank every real
// capture until that date. It counts as captured when it was received.
//
// Stored times are checked the same way as they are read, against the receipt
// time stored beside them. The times as reported are kept.

const MAX_CLOCK_SKEW_SECONDS = 5 * 60;

export function isPlausibleCaptureTime(capturedAt, receivedAt) {
  const captured = Date.parse(capturedAt);
  const received = Date.parse(receivedAt);
  // Without both times there is nothing to compare.
  if (!Number.isFinite(captured) || !Number.isFinite(received)) return true;
  return captured - received <= MAX_CLOCK_SKEW_SECONDS * 1000;
}

export function effectiveCaptureTime(capturedAt, receivedAt) {
  return isPlausibleCaptureTime(capturedAt, receivedAt) ? capturedAt : receivedAt;
}

// effectiveCaptureTime for two ISO-time columns. Column names only: never
// pass a value from a request.
export function effectiveCaptureTimeSql(capturedColumn, receivedColumn) {
  return `CASE
    WHEN ${capturedColumn} > strftime('%Y-%m-%dT%H:%M:%fZ', ${receivedColumn}, '+${MAX_CLOCK_SKEW_SECONDS} seconds')
    THEN ${receivedColumn} ELSE ${capturedColumn} END`;
}

// When a character's snapshot with this capture time was first received.
// Every resend is stored with its own receipt time. Takes columns or
// placeholders only.
export function firstSnapshotReceiptSql(characterId, capturedAt) {
  return `(
    SELECT MIN(first_ingest.received_at)
    FROM character_snapshots same_capture
    JOIN character_snapshot_ingests first_ingest ON first_ingest.snapshot_id = same_capture.id
    WHERE same_capture.character_id = ${characterId} AND same_capture.captured_at = ${capturedAt}
  )`;
}
