import assert from "node:assert/strict";
import test from "node:test";

import {
  SCOPES,
  ServiceError,
  confidenceFor,
  createActorContext,
  decodeCursor,
  encodeCursor,
  pageLimit,
  requireOwnedCharacter,
  requireScope,
  useDatabase,
} from "../src/CombatLab/services/context.js";

// The shared Combat Lab service context (docs/combat-lab/contracts.md, C2).

test("a website session carries every scope; a token only what it was granted", () => {
  const session = createActorContext({ memberId: "m1" });
  assert.deepEqual([...session.actor.scopes].sort(), Object.values(SCOPES).sort());
  const token = createActorContext({ memberId: "m1", via: "pat", scopes: ["read", "admin", "sim:run"] });
  assert.deepEqual(token.actor.scopes, ["read", "sim:run"]);
  assert.doesNotThrow(() => requireScope(token, SCOPES.simRun));
  assert.throws(() => requireScope(token, SCOPES.wishlistWrite), (error) => error instanceof ServiceError && error.status === 403);
  assert.throws(() => createActorContext({}), (error) => error.code === "unauthenticated" && error.status === 401);
});

test("another member's character is indistinguishable from a missing one", () => {
  const rows = { c1: { id: "c1", member_id: "m1" }, c2: { id: "c2", member_id: "m2" } };
  const db = { prepare: () => ({ get: (id) => rows[id] }) };
  const ctx = createActorContext({ memberId: "m1", db });
  assert.equal(useDatabase(ctx, (handle) => requireOwnedCharacter(handle, ctx, "c1")).id, "c1");
  for (const id of ["c2", "missing"]) {
    assert.throws(() => requireOwnedCharacter(db, ctx, id), (error) => error.code === "not_found" && error.status === 404);
  }
  assert.throws(() => requireOwnedCharacter(db, ctx, ""), (error) => error.code === "invalid_input");
});

test("pages are bounded, cursors round-trip and tampered cursors are invalid input", () => {
  assert.equal(pageLimit(undefined), 10);
  assert.equal(pageLimit("500"), 50);
  assert.equal(pageLimit("-3"), 10);
  assert.equal(pageLimit("30", { max: 20 }), 20);
  assert.deepEqual(decodeCursor(encodeCursor({ after: 42 })), { after: 42 });
  assert.equal(decodeCursor(""), null);
  assert.throws(() => decodeCursor("not-a-cursor!"), (error) => error.code === "invalid_input");
});

test("confidence follows sample size and completeness", () => {
  assert.equal(confidenceFor(30, 0.9), "high");
  assert.equal(confidenceFor(30, 0.6), "medium");
  assert.equal(confidenceFor(5), "medium");
  assert.equal(confidenceFor(4), "low");
});
