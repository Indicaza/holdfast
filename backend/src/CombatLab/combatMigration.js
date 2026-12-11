// Combat Lab encounter summaries (docs/combat-lab/contracts.md, C1). One row
// per character and encounter: the Bridge's compact summary plus the columns
// lists, filters and the overview read. Personal data: every row belongs to
// one character and goes with it (ON DELETE CASCADE). Bounded per character
// (CombatLab/combatEncounterRepository.js, docs/DATA_RETENTION.md).
export const combatEncounterMigration = {
  version: 34,
  name: "combat_encounters",
  up(db) {
    db.exec(`
      CREATE TABLE combat_encounters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        encounter_key TEXT NOT NULL,
        batch_id TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
        kind TEXT NOT NULL CHECK(kind IN ('boss', 'dungeon_trash', 'solo', 'pvp', 'unknown')),
        outcome TEXT NOT NULL CHECK(outcome IN ('kill', 'wipe', 'death', 'victory', 'incomplete', 'unknown')),
        tags TEXT NOT NULL DEFAULT '[]',
        encounter_id INTEGER,
        encounter_name TEXT NOT NULL DEFAULT '',
        zone_instance_id INTEGER,
        zone_name TEXT NOT NULL DEFAULT '',
        dungeon_run_id TEXT,
        player_level INTEGER,
        class_id INTEGER,
        role TEXT NOT NULL DEFAULT 'unknown' CHECK(role IN ('tank', 'healer', 'damage', 'unknown')),
        dps INTEGER NOT NULL DEFAULT 0,
        hps INTEGER NOT NULL DEFAULT 0,
        dtps INTEGER NOT NULL DEFAULT 0,
        damage_done INTEGER NOT NULL DEFAULT 0,
        healing_done INTEGER NOT NULL DEFAULT 0,
        damage_taken INTEGER NOT NULL DEFAULT 0,
        deaths INTEGER NOT NULL DEFAULT 0,
        lines_parsed INTEGER NOT NULL DEFAULT 0,
        lines_unparsed INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        missing_start INTEGER NOT NULL DEFAULT 0,
        missing_end INTEGER NOT NULL DEFAULT 0,
        advanced INTEGER NOT NULL DEFAULT 0,
        player_identified INTEGER NOT NULL DEFAULT 0,
        game_build TEXT NOT NULL DEFAULT '',
        realm TEXT NOT NULL DEFAULT '',
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_schema_version INTEGER NOT NULL,
        summary_json BLOB NOT NULL,
        UNIQUE(character_id, encounter_key)
      );
      CREATE INDEX combat_encounters_character_time_idx ON combat_encounters(character_id, started_at DESC, id DESC);
      CREATE INDEX combat_encounters_character_kind_idx ON combat_encounters(character_id, kind, started_at DESC, id DESC);
      CREATE INDEX combat_encounters_character_received_idx ON combat_encounters(character_id, received_at);
      CREATE INDEX combat_encounters_received_idx ON combat_encounters(received_at);
    `);
  },
};
