import crypto from "node:crypto";

import { withGuildDatabase, withGuildTransaction } from "../Data/database.js";
import { MAX_SESSION_LIFETIME_MS } from "./session.js";

// Sessions are signed cookies, so clearing one browser's cookie does not end
// its copies. Logging out records the session here until every copy has
// expired. Only a hash of its random ID is kept, in app_meta.
const REVOKED_SESSION_PREFIX = "revoked_session:";
// The first key after every one that starts with the prefix.
const REVOKED_SESSION_END = "revoked_session;";

function revokedSessionKey(sessionId) {
  const hash = crypto.createHash("sha256").update(sessionId).digest("base64url");
  return `${REVOKED_SESSION_PREFIX}${hash}`;
}

export function revokeSession(sessionId, now = Date.now()) {
  withGuildTransaction((db) => {
    db.prepare("DELETE FROM app_meta WHERE key >= ? AND key < ? AND CAST(value AS INTEGER) <= ?")
      .run(REVOKED_SESSION_PREFIX, REVOKED_SESSION_END, now);
    // Copies of one session can have different expiries (earlier releases
    // extended them), so this outlasts the longest, not just this cookie's.
    db.prepare(`
      INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(
      revokedSessionKey(sessionId),
      String(now + MAX_SESSION_LIFETIME_MS),
      new Date(now).toISOString(),
    );
  });
}

function isSessionRevoked(sessionId) {
  return withGuildDatabase((db) =>
    Boolean(db.prepare("SELECT 1 FROM app_meta WHERE key = ?").get(revokedSessionKey(sessionId))),
  );
}

// Runs right after attachSession, so every route sees a logged-out session as
// signed out. If that cannot be checked, the request is treated the same way.
export function rejectRevokedSession(req, res, next) {
  if (req.auth) {
    try {
      if (isSessionRevoked(req.auth.sessionId)) req.auth = null;
    } catch (error) {
      console.error("Unable to check whether a session was revoked", error);
      req.auth = null;
    }
  }
  next();
}
