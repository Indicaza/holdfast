#!/usr/bin/env bash
set -Eeuo pipefail

IMAGE="${1:-holdfast-ci:latest}"
CONTAINER_NAME="holdfast-production-artifact-smoke"
BASE_URL="http://127.0.0.1:4180"
ROOT="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/holdfast-production-artifact"
DATA_DIR="$ROOT/data"
FIRST_STATE_FILE="$ROOT/first-state.json"
SECOND_STATE_FILE="$ROOT/second-state.json"

cleanup() {
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
}

on_error() {
  local exit_code=$?
  echo "Production artifact smoke failed. Container logs follow:" >&2
  docker logs "$CONTAINER_NAME" 2>&1 || true
  exit "$exit_code"
}

trap cleanup EXIT
trap on_error ERR

rm -rf "$ROOT"
mkdir -p "$DATA_DIR"
chmod 0777 "$DATA_DIR"
cp e2e/fixtures/members.json "$DATA_DIR/members.json"
cp e2e/fixtures/quests.json "$DATA_DIR/quests.json"

start_container() {
  cleanup

  docker run -d \
    --name "$CONTAINER_NAME" \
    -p 127.0.0.1:4180:3000 \
    -v "$DATA_DIR:/data" \
    -e NODE_ENV=production \
    -e PORT=3000 \
    -e GUILD_DATA_DIR=/data \
    -e FRONTEND_URL=https://holdfast-ci.invalid \
    -e SESSION_SECRET=holdfast-production-artifact-session-secret-1234567890 \
    -e DISCORD_CLIENT_ID=11111111111111111 \
    -e DISCORD_CLIENT_SECRET=production-artifact-client-secret \
    -e DISCORD_GUILD_ID=22222222222222222 \
    -e DISCORD_BOT_TOKEN=production-artifact-bot-token \
    -e GUILD_OWNER_DISCORD_IDS=33333333333333333 \
    "$IMAGE" >/dev/null

  for attempt in {1..40}; do
    if curl --fail --silent "$BASE_URL/api/health/ready" >/dev/null; then
      return 0
    fi

    if ! docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -q true; then
      echo "Production container exited before readiness." >&2
      docker logs "$CONTAINER_NAME" 2>&1 || true
      return 1
    fi

    sleep 1
  done

  echo "Production container never became ready." >&2
  docker logs "$CONTAINER_NAME" 2>&1 || true
  return 1
}

probe_state() {
  docker exec "$CONTAINER_NAME" node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync("/data/holdfast.sqlite");
    try {
      const count = (table) => Number(db.prepare("SELECT COUNT(*) AS count FROM " + table).get().count);
      const migration = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
      const focused = db.prepare("SELECT focused_quest_id FROM quest_settings WHERE guild_id = ?").get("guild-holdfast");
      const quest = db.prepare("SELECT title FROM quests WHERE id = ?").get("e2e-supply-run");
      const state = {
        schemaVersion: Number(migration.version),
        members: count("members"),
        quests: count("quests"),
        objectives: count("objectives"),
        assignments: count("assignments"),
        focusedQuestId: focused.focused_quest_id,
        questTitle: quest?.title || "",
        integrity: db.prepare("PRAGMA quick_check").get().quick_check,
        foreignKeyViolations: db.prepare("PRAGMA foreign_key_check").all().length,
      };
      console.log(JSON.stringify(state));
    } finally {
      db.close();
    }
  '
}

probe_expected_schema_version() {
  docker exec -w /app/backend "$CONTAINER_NAME" node --input-type=module -e '
    const { guildMigrationHistory } = await import("/app/backend/src/Data/database.js");
    console.log(Math.max(...guildMigrationHistory().map((entry) => entry.version)));
  '
}

probe_startup_backup() {
  docker exec "$CONTAINER_NAME" node --input-type=module -e '
    import { existsSync, readdirSync } from "node:fs";
    const directory = "/data/deploy-backups";
    const files = existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".sqlite")) : [];
    console.log(JSON.stringify({ files: files.length }));
  '
}

# The Dungeon Atlas as the image serves it (the /api/player/loot/dungeons
# handler and one dungeon's detail): its checked-in datasets must be in the
# image, not only in the repository.
probe_dungeon_atlas() {
  docker exec -w /app/backend "$CONTAINER_NAME" node --input-type=module -e '
    const { readDungeonList } = await import("/app/backend/src/Loot/lootRouter.js");
    const { withAtlasDetail } = await import("/app/backend/src/Atlas/atlasRepository.js");
    const list = readDungeonList();
    const all = [...list.dungeons, ...(list.atlasDungeons || [])].filter((entry) => entry.atlas);
    const detail = withAtlasDetail(null, 36);
    console.log(JSON.stringify({
      atlasDungeons: all.length,
      degraded: list.degraded || [],
      deadminesBosses: detail?.atlas?.bosses?.length || 0,
      deadminesReferenceLoot: (detail?.atlas?.bosses || []).reduce((sum, boss) => sum + boss.referenceLoot.length, 0),
    }));
  '
}

smoke_atlas() {
  local atlas
  atlas="$(probe_dungeon_atlas)"
  echo "$atlas"
  # 26 original instances and the 9 WoW Forever dungeons.
  echo "$atlas" | grep -q '"atlasDungeons":35,'
  echo "$atlas" | grep -q '"degraded":\[\]'
  echo "$atlas" | grep -Eq '"deadminesBosses":[1-9]'
  echo "$atlas" | grep -Eq '"deadminesReferenceLoot":[1-9]'
  curl --silent --output /dev/null --write-out '%{http_code}' "$BASE_URL/api/player/loot/dungeons" | grep -q '^401$'
}

assert_redirect() {
  local route="$1" expected="$2" actual
  actual="$(curl --silent --show-error --output /dev/null --write-out '%{http_code} %{redirect_url}' "$BASE_URL$route")"
  if [[ "$actual" != "$expected" ]]; then
    echo "Unexpected redirect for $route: expected '$expected', got '$actual'" >&2
    return 1
  fi
}

smoke_http() {
  curl --fail --silent "$BASE_URL/api/health/live" | grep -q '"status":"ok"'
  curl --fail --silent "$BASE_URL/api/health/ready" | grep -q '"status":"ok"'
  curl --fail --silent "$BASE_URL/api/quests" | grep -q 'E2E Supply Run'
  # The image serves Holdfast's pages and keeps multi-guild APIs off.
  curl --fail --silent "$BASE_URL/api/site" | grep -q '"guildFeatures":false,"mode":"holdfast"'
  for route in / /holdfast/charter /holdfast/ranks /holdfast/quests /holdfast/members; do
    curl --fail --silent -H 'Accept: text/html' "$BASE_URL$route" | grep -q '<title>Holdfast | Alliance WoW Forever Guild</title>'
  done
  curl --fail --silent -H 'Accept: text/html' "$BASE_URL/" | grep -q 'name="guildweaver-guild-features" content="holdfast"'
  curl --silent --output /dev/null --write-out '%{http_code}' "$BASE_URL/api/guilds" | grep -q '^404$'
  assert_redirect '/holdfast' "301 $BASE_URL/"
  assert_redirect '/quests?q=supply' "301 $BASE_URL/holdfast/quests?q=supply"
  assert_redirect '/register' "302 $BASE_URL/"
  for route in /api/quests/member /api/guild/members; do
    curl --silent --output /dev/null --write-out '%{http_code}' "$BASE_URL$route" | grep -q '^401$'
  done
  curl --silent --output /dev/null --write-out '%{http_code}' "$BASE_URL/api/player/overview" | grep -q '^401$'
}

echo "Booting exact production artifact for the first time..."
start_container
smoke_http
smoke_atlas
probe_state | tee "$FIRST_STATE_FILE"

# The schema version this artifact's own migration list ends at (derived,
# not pinned: archive migrations 27-30 land from parallel branches).
EXPECTED_SCHEMA_VERSION="$(probe_expected_schema_version)"
echo "Expected schema version: $EXPECTED_SCHEMA_VERSION"
[[ "$EXPECTED_SCHEMA_VERSION" =~ ^[0-9]+$ ]]
grep -q "\"schemaVersion\":$EXPECTED_SCHEMA_VERSION," "$FIRST_STATE_FILE"
grep -q '"members":3' "$FIRST_STATE_FILE"
grep -q '"quests":1' "$FIRST_STATE_FILE"
grep -q '"objectives":2' "$FIRST_STATE_FILE"
grep -q '"focusedQuestId":"e2e-supply-run"' "$FIRST_STATE_FILE"
grep -q '"questTitle":"E2E Supply Run"' "$FIRST_STATE_FILE"
grep -q '"integrity":"ok"' "$FIRST_STATE_FILE"
grep -q '"foreignKeyViolations":0' "$FIRST_STATE_FILE"

docker stop "$CONTAINER_NAME" >/dev/null
docker rm "$CONTAINER_NAME" >/dev/null

# If restart persistence is real, the application must not need its original
# import files to reconstruct the guild. Removing them also catches accidental
# fresh-database creation on the second boot.
rm -f "$DATA_DIR/members.json" "$DATA_DIR/quests.json"

echo "Restarting the same production artifact on the same persistent disk..."
start_container
smoke_http
probe_state | tee "$SECOND_STATE_FILE"

if ! cmp --silent "$FIRST_STATE_FILE" "$SECOND_STATE_FILE"; then
  echo "Persistent guild state changed across an artifact restart:" >&2
  diff -u "$FIRST_STATE_FILE" "$SECOND_STATE_FILE" || true
  exit 1
fi

# A pre-migration snapshot is taken only when a release has migrations to
# apply (covered by backend/test/startupBackup.test.js). A first boot has no
# database and an ordinary restart has nothing to migrate: neither copies.
BACKUP_STATE="$(probe_startup_backup)"
echo "$BACKUP_STATE"
echo "$BACKUP_STATE" | grep -q '"files":0'
# Readiness reports the measured startup phases.
curl --fail --silent "$BASE_URL/api/health/ready" | grep -qF '"phases":[{"name":"runtime_directory"'

echo "Production artifact boot, HTTP smoke, dungeon atlas, no snapshot on ordinary restart, migration, and restart persistence all passed."
