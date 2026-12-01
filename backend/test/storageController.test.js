// The storage controller's pure decision (Archive/storageController.js):
// fake metrics, a simulated clock, no database.
import assert from "node:assert/strict";
import test from "node:test";

import {
  composeGate,
  controllerSignals,
  DEFAULT_CONTROLLER_CONFIG,
  evaluateStorageController,
  storageControllerConfig,
  storageGateFor,
  validateControllerConfig,
} from "../src/Archive/storageController.js";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const config = DEFAULT_CONTROLLER_CONFIG;
const OPEN_ADMIN = { blizzard: true, addon: true };

const metrics = (fields = {}) => ({ filesystemFreeBytes: 8 * GiB, filesystemCapacityBytes: 15 * GiB, reusableBytes: 0, walBytes: 0, databaseBytes: 5 * GiB,
  archiveBacklogBytes: 0, replicasOnline: 2, replicasRequired: 2, ingestionBytesPerHour: 0, ...fields });

function driver(initial = null) {
  let state = initial;
  return (fields, now, admin = OPEN_ADMIN, options = {}) => {
    const result = evaluateStorageController({ metrics: fields === null ? null : metrics(fields), state, config: options.config ?? config, admin, now });
    state = result.state;
    return result;
  };
}

test("escalates at once, relaxes one level per cooldown, and only past the exit thresholds", () => {
  const step = driver();
  assert.equal(step({}, 0).state.state, "normal");
  // Effective free = fs free + reusable − 2 GiB reserve.
  assert.equal(step({ filesystemFreeBytes: 4.5 * GiB }, 60).state.state, "throttled", "2.5 GiB effective: under the 3 GiB throttle threshold");
  const paused = step({ filesystemFreeBytes: 2.5 * GiB }, 120);
  assert.equal(paused.state.state, "paused", "0.5 GiB effective: paused at once");
  assert.equal(paused.state.reason, "disk_low");
  assert.deepEqual(paused.gate, { blizzard: false, addon: false, throttle: 0, state: "paused", reason: "disk_low" });
  // Between pause enter (1 GiB) and exit (2 GiB): paused is kept forever.
  assert.equal(step({ filesystemFreeBytes: 3.5 * GiB }, 120 + 10 * config.cooldownSeconds).state.state, "paused", "hysteresis band");
  // Space freed: the calm period starts; relaxing needs it to last a cooldown.
  const calm = 120 + 10 * config.cooldownSeconds + 60;
  assert.equal(step({ filesystemFreeBytes: 8 * GiB }, calm).state.state, "paused", "calm only just began");
  assert.equal(step({ filesystemFreeBytes: 3.5 * GiB }, calm + config.cooldownSeconds / 2).state.state, "paused", "back inside the band: calm restarts");
  const since = calm + config.cooldownSeconds / 2 + 60;
  step({ filesystemFreeBytes: 8 * GiB }, since);
  assert.equal(step({ filesystemFreeBytes: 8 * GiB }, since + config.cooldownSeconds - 1).state.state, "paused");
  assert.equal(step({ filesystemFreeBytes: 8 * GiB }, since + config.cooldownSeconds).state.state, "throttled", "a full calm cooldown: one level down");
  assert.equal(step({ filesystemFreeBytes: 8 * GiB }, since + config.cooldownSeconds + 60).state.state, "throttled", "the next level waits its own cooldown");
  const resumed = step({ filesystemFreeBytes: 8 * GiB }, since + 2 * config.cooldownSeconds);
  assert.equal(resumed.state.state, "normal", "auto-resume once capacity is safe");
  assert.equal(resumed.state.reason, "recovered");
  assert.deepEqual(resumed.gate, { blizzard: true, addon: true, throttle: 1, state: "normal", reason: "recovered" });
  assert.equal(resumed.state.transitions, 4);
});

test("reusable SQLite pages count as free; the reserve is kept for the rest of Guildweaver", () => {
  assert.equal(evaluateStorageController({ metrics: metrics({ filesystemFreeBytes: 2.5 * GiB, reusableBytes: 3 * GiB }), now: 0 }).state.state, "normal");
  const tight = storageControllerConfig({ ARCHIVE_RESERVE_BYTES: String(6 * GiB) });
  assert.equal(evaluateStorageController({ metrics: metrics({ filesystemFreeBytes: 8 * GiB }), config: tight, now: 0 }).state.state, "throttled");
  assert.equal(controllerSignals(metrics({ filesystemFreeBytes: 3 * GiB, reusableBytes: GiB }), config).effectiveFreeBytes, 2 * GiB);
});

test("a long sawtooth never oscillates faster than the cooldown allows", () => {
  const step = driver();
  let transitions = 0;
  let previous = "normal";
  const HOURS = 72;
  // Free space swings between 0.5 and 8 GiB every 10 minutes.
  for (let now = 0; now <= HOURS * 3600; now += 300) {
    const free = Math.floor(now / 600) % 2 === 0 ? 8 * GiB : 2.5 * GiB;
    const { state } = step({ filesystemFreeBytes: free }, now);
    if (state.state !== previous) transitions += 1;
    previous = state.state;
  }
  assert.ok(transitions <= 2, `the controller stays paused through the sawtooth (${transitions} transitions)`);
  // A slow sawtooth (period longer than the cooldown): at most one relaxation per cooldown.
  const slow = driver();
  let relaxations = 0;
  let last = "normal";
  for (let now = 0; now <= HOURS * 3600; now += 300) {
    const free = Math.floor(now / 7200) % 2 === 0 ? 8 * GiB : 2.5 * GiB;
    const { state } = slow({ filesystemFreeBytes: free }, now);
    if (["normal", "throttled", "paused"].indexOf(state.state) < ["normal", "throttled", "paused"].indexOf(last)) relaxations += 1;
    last = state.state;
  }
  assert.ok(relaxations <= (HOURS * 3600) / config.cooldownSeconds, `relaxations bounded by the cooldown (${relaxations})`);
});

test("an administrator pause or kill switch is never overridden", () => {
  const cases = [
    { blizzard: false, addon: true },
    { blizzard: true, addon: false },
    { blizzard: false, addon: false },
    { blizzard: true, addon: true, killSwitch: true },
    { blizzard: true, addon: true, killSwitch: "yes" },
  ];
  for (const admin of cases) {
    for (const free of [0.5, 3.5, 5, 8, 14]) {
      const { gate } = evaluateStorageController({ metrics: metrics({ filesystemFreeBytes: free * GiB }), admin, now: 0 });
      if (!admin.blizzard || admin.killSwitch) assert.equal(gate.blizzard, false, JSON.stringify(admin));
      if (!admin.addon || admin.killSwitch) assert.equal(gate.addon, false, JSON.stringify(admin));
    }
  }
  // The gate only restricts: an open admin never gets more than storage allows.
  assert.deepEqual(composeGate(storageGateFor("paused", "disk_low"), { blizzard: true, addon: true }).blizzard, false);
  assert.deepEqual(composeGate(storageGateFor("normal", "ok"), null), storageGateFor("normal", "ok"));
});

test("replicas away with a growing backlog pause ingestion; replicas online but behind only throttle", () => {
  const away = evaluateStorageController({ metrics: metrics({ archiveBacklogBytes: 2.5 * GiB, replicasOnline: 0 }), now: 0 });
  assert.equal(away.state.state, "paused");
  assert.equal(away.state.reason, "archive_backlog_replicas_away");
  const oneAway = evaluateStorageController({ metrics: metrics({ archiveBacklogBytes: 2.5 * GiB, replicasOnline: 1 }), now: 0 });
  assert.equal(oneAway.state.state, "paused", "both required replicas must be online");
  const behind = evaluateStorageController({ metrics: metrics({ archiveBacklogBytes: 2.5 * GiB, replicasOnline: 2 }), now: 0 });
  assert.equal(behind.state.state, "throttled");
  assert.equal(behind.state.reason, "archive_backlog");
  // Replicas come back and catch up: resume.
  const step = driver(away.state);
  assert.equal(step({ archiveBacklogBytes: 1.8 * GiB, replicasOnline: 0 }, config.cooldownSeconds * 3).state.state, "paused", "inside the hysteresis band");
  step({ archiveBacklogBytes: 1.8 * GiB, replicasOnline: 2 }, config.cooldownSeconds * 4);
  assert.equal(step({ archiveBacklogBytes: 1.8 * GiB, replicasOnline: 2 }, config.cooldownSeconds * 5).state.state, "throttled", "replicas back: throttled while behind");
  step({ archiveBacklogBytes: 0, replicasOnline: 2 }, config.cooldownSeconds * 6);
  assert.equal(step({ archiveBacklogBytes: 0, replicasOnline: 2 }, config.cooldownSeconds * 7).state.state, "normal", "caught up: resumed");
});

test("WAL growth counts as pressure", () => {
  assert.equal(evaluateStorageController({ metrics: metrics({ walBytes: 1.5 * GiB }), now: 0 }).state.reason, "wal_large");
  assert.equal(evaluateStorageController({ metrics: metrics({ walBytes: 1.5 * GiB }), now: 0 }).state.state, "throttled");
  assert.equal(evaluateStorageController({ metrics: metrics({ walBytes: 4 * GiB }), now: 0 }).state.state, "paused");
  const step = driver();
  step({ walBytes: 1.5 * GiB }, 0);
  assert.equal(step({ walBytes: 700 * MiB }, config.cooldownSeconds + 1).state.state, "throttled", "above the 512 MiB exit");
  step({ walBytes: 100 * MiB }, config.cooldownSeconds + 2);
  assert.equal(step({ walBytes: 100 * MiB }, 2 * config.cooldownSeconds + 2).state.state, "normal", "checkpointed: back to normal");
});

test("a short runway throttles; the rate seen while normal still decides when paused ingestion resumes", () => {
  // 6 GiB effective at 100 MiB/h: about 61 hours.
  const fast = evaluateStorageController({ metrics: metrics({ ingestionBytesPerHour: 100 * MiB }), now: 0 });
  assert.equal(fast.state.state, "throttled");
  assert.equal(fast.state.reason, "runway_short");
  const step = driver();
  step({ ingestionBytesPerHour: 300 * MiB }, 0);
  assert.equal(step({ ingestionBytesPerHour: 300 * MiB }, 60).state.state, "paused", "about 20 hours of runway");
  // Paused: the measured rate drops to zero, which must not read as an endless runway.
  const later = step({ ingestionBytesPerHour: 0 }, 10 * config.cooldownSeconds);
  assert.equal(later.state.state, "paused", `still paused: ${later.state.signals.runwayHours} hours at the last normal rate`);
});

test("missing metrics never relax the state", () => {
  const step = driver();
  step({ filesystemFreeBytes: 2.5 * GiB }, 0);
  assert.equal(step(null, 10 * config.cooldownSeconds).state.state, "paused");
  assert.equal(step({ filesystemFreeBytes: undefined }, 20 * config.cooldownSeconds).state.state, "paused");
  assert.equal(evaluateStorageController({ metrics: metrics({ replicasOnline: undefined, archiveBacklogBytes: 3 * GiB }), now: 0 }).state.state, "paused",
    "unknown replica availability counts as away");
});

test("configuration is validated: an exit threshold on the wrong side falls back to its defaults", () => {
  const custom = storageControllerConfig({ ARCHIVE_CONTROLLER_CONFIG: JSON.stringify({ pauseEnterFreeBytes: 5 * GiB, pauseExitFreeBytes: 4 * GiB, cooldownSeconds: 60, bogus: 1 }),
    ARCHIVE_CONTROLLER_COOLDOWN_SECONDS: "120", ARCHIVE_CONTROLLER_THROTTLE: "0.25" });
  assert.equal(custom.pauseEnterFreeBytes, config.pauseEnterFreeBytes);
  assert.equal(custom.pauseExitFreeBytes, config.pauseExitFreeBytes);
  assert.equal(custom.cooldownSeconds, 120);
  assert.equal(custom.throttle, 0.25);
  assert.equal("bogus" in custom, false);
  assert.deepEqual(storageControllerConfig({ ARCHIVE_CONTROLLER_CONFIG: "{nope", ARCHIVE_CONTROLLER_THROTTLE: "3" }), validateControllerConfig({}));
  assert.equal(validateControllerConfig({ throttle: 0 }).throttle, config.throttle);
  assert.equal(validateControllerConfig({ walThrottleExitBytes: 2 * GiB }).walThrottleExitBytes, config.walThrottleExitBytes);
  assert.equal(storageGateFor("bogus").state, "paused", "an unknown state is the safe one");
  assert.equal(evaluateStorageController({ metrics: metrics({ filesystemFreeBytes: 4.5 * GiB }), now: 0, config: { ...config, throttle: 0.25 } }).gate.throttle, 0.25);
});

test("no usable sample for 15 minutes pauses ingestion; samples coming back resume it step by step", () => {
  const step = driver();
  assert.equal(step({}, 0).state.state, "normal");
  assert.equal(step(null, 900).state.state, "normal", "a short gap holds the last decision");
  assert.equal(step({ filesystemFreeBytes: null }, 901).state.reason, "metrics_unavailable", "database figures without disk figures are not a sample");
  const paused = step(null, 960);
  assert.equal(paused.state.state, "paused");
  assert.deepEqual([paused.gate.blizzard, paused.gate.addon], [false, false]);
  step({}, 1000);
  assert.equal(step({}, 1000 + config.cooldownSeconds).state.state, "throttled");
  assert.equal(step({}, 1000 + 2 * config.cooldownSeconds).state.state, "normal");
});

test("the Auction House's own size is capped however much disk is free", () => {
  const step = driver();
  assert.equal(step({ marketBytes: 2.4 * GiB }, 0).state.state, "normal");
  const throttled = step({ marketBytes: 2.6 * GiB, filesystemFreeBytes: 12 * GiB }, 60);
  assert.deepEqual([throttled.state.state, throttled.state.reason], ["throttled", "market_budget"]);
  const paused = step({ marketBytes: 3.1 * GiB, filesystemFreeBytes: 12 * GiB }, 120);
  assert.deepEqual([paused.gate.blizzard, paused.gate.addon, paused.state.reason], [false, false, "market_budget"]);
  assert.equal(step({ marketBytes: 2.9 * GiB }, 120 + 10 * config.cooldownSeconds).state.state, "paused", "kept until it is clearly under the cap");
  assert.equal(driver()({ marketBytes: null, marketSizeUnknown: true }, 0).state.reason, "market_size_unknown", "an unmeasured size is not a small one");
});
