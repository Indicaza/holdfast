// Personal access tokens for the MCP endpoint (docs/combat-lab/MCP.md).
// Version 35 is reserved for this table (ADR-001 §6). Only a SHA-256 of the
// token is kept; the token itself is shown once, when it is created.
//   prefix      the first characters of the token, so a player can tell
//               their tokens apart ("gwp_7Hq2…"); not enough to use one
//   scopes_json the scopes granted, a JSON array ("read", "wishlist:write")
//   expires_at  null for a token that does not expire
export const accessTokenMigration = {
  version: 35,
  name: "api_access_tokens",
  up(db) {
    db.exec(`
      CREATE TABLE api_access_tokens (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL,
        scopes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX api_access_tokens_member_idx ON api_access_tokens(member_id, revoked_at, created_at DESC);
    `);
  },
};
