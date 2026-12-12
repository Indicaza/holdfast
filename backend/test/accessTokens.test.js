import assert from "node:assert/strict";
import test from "node:test";

import { authenticateAccessToken, createAccessToken, listAccessTokens, MAX_ACTIVE_TOKENS } from "../src/CombatLab/services/accessTokenService.js";
import { createActorContext } from "../src/CombatLab/services/context.js";
import { withGuildDatabase } from "../src/Data/database.js";
import { memberIds, persistentState, withHttpApp } from "../testSupport/httpHarness.js";

// Personal access tokens: shown once, stored hashed, scoped, expiring,
// revocable, and managed only from a website session.

const session = (memberId = memberIds.member) => createActorContext({ memberId, via: "session" });
const create = (request, body, persona = "member") => request("/api/account/access-tokens", { persona, method: "POST", body });

test("a token is shown once, stored only as a hash, and authenticates its member with its scopes", () => withHttpApp(async ({ request }) => {
  const created = await create(request, { name: "  Claude   Code ", scopes: ["wishlist:write", "wishlist:write"] });
  assert.equal(created.status, 201, created.text);
  const { token, accessToken } = created.json;
  assert.match(token, /^gwp_[0-9A-Za-z]{43}$/);
  assert.equal(accessToken.name, "Claude Code");
  assert.deepEqual(accessToken.scopes, ["read", "wishlist:write"], "read always, duplicates once");
  assert.equal(accessToken.prefix, token.slice(0, 10));
  assert.equal(accessToken.status, "active");
  assert.ok(Date.parse(accessToken.expiresAt) > Date.now() + 89 * 86_400_000, "90 days by default");

  assert.equal(JSON.stringify(persistentState()).includes(token), false, "the raw token is stored nowhere");
  const row = withGuildDatabase((db) => db.prepare("SELECT token_hash, member_id FROM api_access_tokens WHERE id = ?").get(accessToken.id));
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(row.member_id, memberIds.member);

  const listed = await request("/api/account/access-tokens", { persona: "member" });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.items.map((item) => item.id), [accessToken.id]);
  assert.equal(listed.text.includes(token), false, "listing never shows the token");
  assert.equal((await request("/api/account/access-tokens", { persona: "officer" })).json.items.length, 0, "only the member's own tokens");

  const principal = authenticateAccessToken(token);
  assert.deepEqual([principal.tokenId, principal.memberId, principal.scopes], [accessToken.id, memberIds.member, ["read", "wishlist:write"]]);
  for (const bad of ["", "gwp_short", `${token}x`, token.replace(/^gwp_/, "gwd_"), `gwp_${"0".repeat(43)}`, null]) {
    assert.equal(authenticateAccessToken(bad), null, String(bad).slice(0, 12));
  }
}));

test("names, scopes and expiry are validated; null means no expiry", () => withHttpApp(async ({ request }) => {
  for (const body of [{ name: "" }, { name: "x".repeat(61) }, { name: "a", scopes: ["admin"] }, { name: "a", scopes: "read" },
    { name: "a", expiresInDays: 0 }, { name: "a", expiresInDays: 366 }, { name: "a", expiresInDays: 1.5 }]) {
    const response = await create(request, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.json.error, "invalid_input");
  }
  const forever = await create(request, { name: "Inspector", expiresInDays: null });
  assert.equal(forever.status, 201);
  assert.equal(forever.json.accessToken.expiresAt, null);
  assert.equal(authenticateAccessToken(forever.json.token).expiresAt, null);
}));

test("expired and revoked tokens stop working; another member's token cannot be revoked", () => withHttpApp(async ({ request }) => {
  const now = Date.now();
  const expired = createAccessToken(session(), { name: "Old", expiresInDays: 1 }, { now: now - 2 * 86_400_000 });
  assert.equal(authenticateAccessToken(expired.token), null);
  assert.equal(listAccessTokens(session()).items.find((item) => item.id === expired.accessToken.id).status, "expired");

  const live = (await create(request, { name: "Live" })).json;
  assert.ok(authenticateAccessToken(live.token));
  assert.equal((await request(`/api/account/access-tokens/${live.accessToken.id}`, { persona: "officer", method: "DELETE" })).status, 404, "not yours: not found");
  assert.ok(authenticateAccessToken(live.token), "still works");
  const revoked = await request(`/api/account/access-tokens/${live.accessToken.id}`, { persona: "member", method: "DELETE" });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.accessToken.status, "revoked");
  assert.equal(authenticateAccessToken(live.token), null);
  assert.equal((await request(`/api/account/access-tokens/${live.accessToken.id}`, { persona: "member", method: "DELETE" })).status, 200, "revoking twice is fine");
  assert.equal((await request("/api/account/access-tokens/pat_missing", { persona: "member", method: "DELETE" })).status, 404);
}));

test("at most ten active tokens; revoked and expired ones do not count", () => withHttpApp(async ({ request }) => {
  createAccessToken(session(), { name: "expired" }, { now: Date.now() - 400 * 86_400_000 });
  const ids = [];
  for (let index = 0; index < MAX_ACTIVE_TOKENS; index += 1) ids.push((await create(request, { name: `t${index}` })).json.accessToken.id);
  const over = await create(request, { name: "one too many" });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, "limit_exceeded");
  await request(`/api/account/access-tokens/${ids[0]}`, { persona: "member", method: "DELETE" });
  assert.equal((await create(request, { name: "after revoking" })).status, 201);
}));

test("only a website session manages tokens, from a trusted origin", () => withHttpApp(async ({ request }) => {
  assert.equal((await request("/api/account/access-tokens")).status, 401);
  assert.equal((await request("/api/account/access-tokens", { method: "POST", body: { name: "x" } })).status, 401);
  assert.equal((await request("/api/account/access-tokens", { persona: "member", method: "POST", body: { name: "x" },
    headers: { Origin: "https://evil.example" } })).status, 403);
  const minted = createAccessToken(session(), { name: "pat", scopes: ["wishlist:write"] });
  const asToken = createActorContext({ memberId: memberIds.member, scopes: minted.accessToken.scopes, via: "pat" });
  assert.throws(() => createAccessToken(asToken, { name: "nested" }), { code: "forbidden" });
  assert.throws(() => listAccessTokens(asToken), { code: "forbidden" });
  // A token context keeps only known scopes; a session has them all.
  assert.deepEqual(createActorContext({ memberId: "m", scopes: ["read", "admin", "sim:run"], via: "pat" }).actor.scopes, ["read", "sim:run"]);
  assert.deepEqual([...session().actor.scopes].sort(), ["read", "sim:run", "wishlist:write"]);
}));

test("last use is recorded at most once a minute", () => withHttpApp(async () => {
  const { token, accessToken } = createAccessToken(session(), { name: "clock" });
  const lastUsed = () => withGuildDatabase((db) => db.prepare("SELECT last_used_at FROM api_access_tokens WHERE id = ?").get(accessToken.id).last_used_at);
  const start = Date.now();
  authenticateAccessToken(token, { now: start });
  assert.equal(lastUsed(), new Date(start).toISOString());
  authenticateAccessToken(token, { now: start + 30_000 });
  assert.equal(lastUsed(), new Date(start).toISOString(), "within a minute: unchanged");
  authenticateAccessToken(token, { now: start + 61_000 });
  assert.equal(lastUsed(), new Date(start + 61_000).toISOString());
}));

test("a member's tokens go with the member", () => withHttpApp(async () => {
  const { token } = createAccessToken(session(), { name: "cascade" });
  withGuildDatabase((db) => {
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare("DELETE FROM members WHERE id = ?").run(memberIds.member);
  });
  assert.equal(authenticateAccessToken(token), null);
  assert.equal(withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS n FROM api_access_tokens").get().n), 0);
}));
