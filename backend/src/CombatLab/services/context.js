// Shared context for Combat Lab application services.
//
// Every service is `(ctx, input) => result`. REST routes and MCP tools build a
// ctx from their own authentication and call the same function, so ownership,
// scopes and limits are enforced once, here and in the services.
// See docs/combat-lab/contracts.md (C2).

import { withGuildDatabase, withGuildTransaction } from "../../Data/database.js";

export const SCOPES = Object.freeze({
  read: "read",
  wishlistWrite: "wishlist:write",
  simRun: "sim:run",
});

const ALL_SCOPES = new Set(Object.values(SCOPES));

export class ServiceError extends Error {
  constructor(code, message, { status = 400, details } = {}) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const notFound = (what = "resource") =>
  new ServiceError("not_found", `${what} not found`, { status: 404 });

export const invalidInput = (message, details) =>
  new ServiceError("invalid_input", message, { status: 400, details });

export const forbiddenScope = (scope) =>
  new ServiceError("insufficient_scope", `this action needs the ${scope} scope`, { status: 403 });

export const limitExceeded = (message) =>
  new ServiceError("limit_exceeded", message, { status: 429 });

// A website session carries every scope; tokens carry what they were granted.
export function createActorContext({ memberId, scopes, via = "session", db } = {}) {
  if (typeof memberId !== "string" || memberId === "") {
    throw new ServiceError("unauthenticated", "sign in required", { status: 401 });
  }
  const granted = via === "session" ? [...ALL_SCOPES] : (scopes ?? []).filter((s) => ALL_SCOPES.has(s));
  return Object.freeze({ db, actor: Object.freeze({ memberId, scopes: Object.freeze(granted), via }) });
}

export function requireScope(ctx, scope) {
  if (!ctx?.actor?.scopes?.includes(scope)) throw forbiddenScope(scope);
}

// Runs `fn(db)` on the ctx's database (a transaction's handle in tests and
// composed services) or on the shared connection.
export function useDatabase(ctx, fn) {
  return ctx?.db ? fn(ctx.db) : withGuildDatabase(fn);
}

// The same for writes: one transaction on the shared connection, or the
// caller's handle when it already holds one.
export function useTransaction(ctx, fn) {
  return ctx?.db ? fn(ctx.db) : withGuildTransaction(fn);
}

// A character the actor does not own does not exist, as far as they can tell.
export function requireOwnedCharacter(db, ctx, characterId) {
  if (typeof characterId !== "string" || characterId === "" || characterId.length > 200) {
    throw invalidInput("characterId is required");
  }
  const row = db
    .prepare("SELECT id, member_id, name, race, class_name, spec FROM characters WHERE id = ?")
    .get(characterId);
  if (!row || row.member_id !== ctx.actor.memberId) throw notFound("character");
  return row;
}

// Bounded page sizes everywhere: default 10, never above `max`.
export function pageLimit(value, { fallback = 10, max = 50 } = {}) {
  const n = Number.parseInt(value ?? fallback, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// Opaque cursors: base64url JSON. Tampered cursors are invalid input, not 500s.
export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return null;
  try {
    const value = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (value && typeof value === "object") return value;
  } catch {
    // fall through
  }
  throw invalidInput("cursor is not valid");
}

// Confidence from sample size and completeness (contracts C2).
export function confidenceFor(samples, completeRatio = 1) {
  if (samples >= 30 && completeRatio >= 0.8) return "high";
  if (samples >= 5 && completeRatio >= 0.5) return "medium";
  return "low";
}
