// Combat Lab simulation jobs (docs/combat-lab/contracts.md, C4). Version 36
// is reserved for this table (ADR-001 §6). The website and MCP enqueue a
// gw.sim.request/1; the member's own Guildweaver Bridge claims it, runs the
// engine on the player's computer and posts gw.sim.result/1 back. The
// server never simulates (ADR-001 D6).
//
//   status          queued → claimed → running → completed | failed |
//                   unsupported | timeout; queued/claimed/running can also
//                   become cancelled, and queued becomes expired
//   request_hash    sha256 of the canonical request without jobId and the
//                   character's capture metadata: the result cache key, with
//                   engine_id and engine_version. Results are only reused for
//                   the same member (simulationService.js)
//   engine_version  the version the claiming Bridge offered (claim) and then
//                   reported (result); '' while queued
//   queued_at       when the job (re)entered the queue: a job not claimed
//                   within 10 minutes of it expires with bridge_offline
//   claim_count     claims so far; a lease that runs out requeues the job
//                   once, then fails it
//   cached_from     the job whose result this one reuses (no engine run)
//   comparison_id   jobs of one compare_builds call share it
//   label           the variant's display name (player text)
//   notes_json      caveats found while building the request (what it
//                   could not carry), shown with the result
//
// Personal data, deleted with the member or the character. Bounded: at most
// 5 open and 100 new per member per day; finished rows are pruned 14 days
// after they finish (docs/DATA_RETENTION.md).
export const simJobMigration = {
  version: 36,
  name: "combat_sim_jobs",
  up(db) {
    db.exec(`
      CREATE TABLE combat_sim_jobs (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('queued', 'claimed', 'running', 'completed', 'failed', 'unsupported', 'timeout', 'cancelled', 'expired')),
        label TEXT NOT NULL DEFAULT 'current',
        comparison_id TEXT,
        variant_index INTEGER NOT NULL DEFAULT 0,
        request_json TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        engine_id TEXT NOT NULL,
        engine_version TEXT NOT NULL DEFAULT '',
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        cached_from TEXT,
        notes_json TEXT NOT NULL DEFAULT '[]',
        device_id TEXT REFERENCES guildweaver_devices(id) ON DELETE SET NULL,
        lease_expires_at TEXT,
        claim_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        claimed_at TEXT,
        heartbeat_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX combat_sim_jobs_claim_idx ON combat_sim_jobs(member_id, status, created_at);
      CREATE INDEX combat_sim_jobs_member_created_idx ON combat_sim_jobs(member_id, created_at);
      CREATE INDEX combat_sim_jobs_cache_idx ON combat_sim_jobs(member_id, request_hash, engine_id, engine_version, status, finished_at);
      CREATE INDEX combat_sim_jobs_sweep_idx ON combat_sim_jobs(status, queued_at);
      CREATE INDEX combat_sim_jobs_lease_idx ON combat_sim_jobs(status, lease_expires_at);
      CREATE INDEX combat_sim_jobs_finished_idx ON combat_sim_jobs(finished_at);
      CREATE INDEX combat_sim_jobs_comparison_idx ON combat_sim_jobs(comparison_id) WHERE comparison_id IS NOT NULL;
    `);
  },
};
