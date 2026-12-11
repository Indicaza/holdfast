// Personal access tokens: how an AI client (Claude Code, a Claude custom
// connector, MCP Inspector) acts for one player on /mcp. A token is
// `gwp_` + base62 of 32 random bytes, shown once; only its SHA-256 is
// stored. Each carries scopes (context.js SCOPES), an optional expiry, and
// can be revoked at once. Only a signed-in website session manages tokens:
// a token cannot mint or revoke tokens.

import crypto from "node:crypto";

import { SCOPES, ServiceError, invalidInput, limitExceeded, notFound, useDatabase, useTransaction } from "./context.js";

export const TOKEN_PREFIX = "gwp_";
export const MAX_ACTIVE_TOKENS = 10;
export const MAX_TOKEN_NAME = 60;
export const MAX_EXPIRY_DAYS = 365;
export const DEFAULT_EXPIRY_DAYS = 90;
// Least time between two last_used_at writes for one token.
const LAST_USED_RESOLUTION_MS = 60_000;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const TOKEN_PATTERN = /^gwp_[0-9A-Za-z]{40,60}$/;
const GRANTABLE = new Set(Object.values(SCOPES));

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function base62(bytes) {
  let n = BigInt(`0x${bytes.toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  // 32 bytes is at most 43 base62 digits; pad so every token has one length.
  return out.padStart(43, "0");
}

export function generateAccessToken() {
  return `${TOKEN_PREFIX}${base62(crypto.randomBytes(32))}`;
}

function requireSessionActor(ctx) {
  if (ctx?.actor?.via !== "session") {
    throw new ServiceError("forbidden", "access tokens are managed from the website only", { status: 403 });
  }
}

function cleanName(value) {
  const name = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!name || name.length > MAX_TOKEN_NAME) throw invalidInput(`name is required (1-${MAX_TOKEN_NAME} characters)`);
  return name;
}

function cleanScopes(value) {
  if (value === undefined || value === null) return [SCOPES.read];
  if (!Array.isArray(value) || value.length > 10) throw invalidInput("scopes must be a list");
  const unknown = value.filter((scope) => !GRANTABLE.has(scope));
  if (unknown.length) throw invalidInput(`unknown scope: ${unknown.map(String).join(", ").slice(0, 80)}`);
  // Every token can read; write scopes are added on top.
  return [...new Set([SCOPES.read, ...value])].sort();
}

function cleanExpiry(value, now) {
  if (value === null) return null;
  const days = value === undefined ? DEFAULT_EXPIRY_DAYS : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    throw invalidInput(`expiresInDays must be a whole number from 1 to ${MAX_EXPIRY_DAYS}, or null for no expiry`);
  }
  return new Date(now + days * 86_400_000).toISOString();
}

function parseScopes(json) {
  try {
    const scopes = JSON.parse(json || "[]");
    return Array.isArray(scopes) ? scopes.filter((scope) => GRANTABLE.has(scope)) : [];
  } catch {
    return [];
  }
}

function statusOf(row, now) {
  if (row.revoked_at) return "revoked";
  if (row.expires_at && Date.parse(row.expires_at) <= now) return "expired";
  return "active";
}

function tokenView(row, now = Date.now()) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes_json),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at || null,
    expiresAt: row.expires_at || null,
    revokedAt: row.revoked_at || null,
    status: statusOf(row, now),
  };
}

function activeCount(db, memberId, nowIso) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM api_access_tokens
    WHERE member_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).get(memberId, nowIso).n);
}

// Creates a token for the signed-in player. The raw token is in the result
// and nowhere else: it cannot be shown again.
export function createAccessToken(ctx, { name, scopes, expiresInDays } = {}, { now = Date.now() } = {}) {
  requireSessionActor(ctx);
  const memberId = ctx.actor.memberId;
  const clean = { name: cleanName(name), scopes: cleanScopes(scopes), expiresAt: cleanExpiry(expiresInDays, now) };
  return useTransaction(ctx, (db) => {
    if (!db.prepare("SELECT 1 FROM members WHERE id = ?").get(memberId)) {
      throw new ServiceError("account_not_ready", "your account is not set up yet; reload the site and try again", { status: 409 });
    }
    const nowIso = new Date(now).toISOString();
    if (activeCount(db, memberId, nowIso) >= MAX_ACTIVE_TOKENS) {
      throw limitExceeded(`at most ${MAX_ACTIVE_TOKENS} active tokens; revoke one first`);
    }
    const token = generateAccessToken();
    const row = {
      id: `pat_${crypto.randomBytes(9).toString("base64url")}`,
      member_id: memberId,
      name: clean.name,
      token_hash: sha256(token),
      prefix: token.slice(0, TOKEN_PREFIX.length + 6),
      scopes_json: JSON.stringify(clean.scopes),
      created_at: nowIso,
      last_used_at: null,
      expires_at: clean.expiresAt,
      revoked_at: null,
    };
    db.prepare(`INSERT INTO api_access_tokens (id, member_id, name, token_hash, prefix, scopes_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.member_id, row.name, row.token_hash, row.prefix, row.scopes_json, row.created_at, row.expires_at);
    return { token, accessToken: tokenView(row, now) };
  });
}

// The player's tokens, newest first: active ones, then expired and revoked.
export function listAccessTokens(ctx, { now = Date.now() } = {}) {
  requireSessionActor(ctx);
  return useDatabase(ctx, (db) => {
    const rows = db.prepare(`SELECT * FROM api_access_tokens WHERE member_id = ? ORDER BY (revoked_at IS NULL) DESC, created_at DESC, id LIMIT 100`)
      .all(ctx.actor.memberId);
    const items = rows.map((row) => tokenView(row, now));
    return {
      items,
      limits: { maxActive: MAX_ACTIVE_TOKENS, maxExpiryDays: MAX_EXPIRY_DAYS, defaultExpiryDays: DEFAULT_EXPIRY_DAYS },
      scopes: Object.values(SCOPES),
    };
  });
}

// Revokes one of the player's tokens; it stops working on its next request.
// Another player's token is not found, like one that does not exist.
export function revokeAccessToken(ctx, { tokenId } = {}, { now = Date.now() } = {}) {
  requireSessionActor(ctx);
  const id = String(tokenId ?? "");
  if (!id || id.length > 40) throw invalidInput("tokenId is required");
  return useTransaction(ctx, (db) => {
    const row = db.prepare("SELECT * FROM api_access_tokens WHERE id = ? AND member_id = ?").get(id, ctx.actor.memberId);
    if (!row) throw notFound("access token");
    if (!row.revoked_at) {
      row.revoked_at = new Date(now).toISOString();
      db.prepare("UPDATE api_access_tokens SET revoked_at = ? WHERE id = ?").run(row.revoked_at, row.id);
    }
    return { accessToken: tokenView(row, now) };
  });
}

// The principal behind a raw token, or null for anything that is not a
// live token (malformed, unknown, revoked, expired, or its account gone).
// Records when the token was last used, at most once a minute.
export function authenticateAccessToken(rawToken, { db: handle, now = Date.now() } = {}) {
  if (typeof rawToken !== "string" || !TOKEN_PATTERN.test(rawToken)) return null;
  return useDatabase(handle ? { db: handle } : null, (db) => {
    const row = db.prepare(`SELECT t.* FROM api_access_tokens t JOIN members m ON m.id = t.member_id WHERE t.token_hash = ?`).get(sha256(rawToken));
    if (!row || statusOf(row, now) !== "active") return null;
    const last = Date.parse(row.last_used_at || "");
    if (!Number.isFinite(last) || now - last >= LAST_USED_RESOLUTION_MS) {
      db.prepare("UPDATE api_access_tokens SET last_used_at = ? WHERE id = ?").run(new Date(now).toISOString(), row.id);
    }
    return {
      tokenId: row.id,
      memberId: row.member_id,
      scopes: parseScopes(row.scopes_json),
      expiresAt: row.expires_at ? Math.floor(Date.parse(row.expires_at) / 1000) : null,
    };
  });
}
