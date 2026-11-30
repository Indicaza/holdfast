import assert from "node:assert/strict";
import test from "node:test";

import express from "express";

import { createDiscordAuthRouter } from "../src/Auth/discordAuth.js";
import { createDiscordSessionRefresher } from "../src/Auth/discordSession.js";
import { MAX_SESSION_LIFETIME_MS, setSession, signWithSessionSecret } from "../src/Auth/session.js";
import { rejectRevokedSession, revokeSession } from "../src/Auth/sessionRevocation.js";
import { withGuildDatabase } from "../src/Data/database.js";
import { withHttpApp } from "../testSupport/httpHarness.js";

// A copied session cookie: what logging out does to it, and whether it can
// keep itself alive.

const DAY = 24 * 60 * 60 * 1000;
const user = { id: "discord-session-ash", username: "ash" };

function issue(overrides = {}) {
  let header;
  setSession({ append: (_name, value) => { header = value; } }, {
    user, permissions: [], homeServer: false, verifiedAt: Date.now(), ...overrides,
  });
  return header.split(";", 1)[0];
}

// A cookie exactly as an earlier release signed it.
function legacyCookie({ verifiedAt = Date.now() - DAY, exp = Date.now() + 10 * DAY, ...overrides } = {}) {
  const payload = Buffer.from(JSON.stringify({ user, permissions: [], homeServer: false, verifiedAt, exp, ...overrides })).toString("base64url");
  return `guild_session=${payload}.${signWithSessionSecret(payload)}`;
}

const decode = (cookie) => JSON.parse(Buffer.from(decodeURIComponent(cookie.split("=")[1]).split(".")[0], "base64url").toString("utf8"));
const refreshed = (response) => response.headers.getSetCookie().find((value) => value.startsWith("guild_session="));
const me = (request, cookie) => request("/api/me", { rawCookie: cookie });
const signOut = (request, cookie) => request("/api/auth/logout", { method: "POST", rawCookie: cookie });
const signedIn = async (request, cookie) => (await me(request, cookie)).json.authenticated;

test("a copied cookie stops working after logout, on every route", () => withHttpApp(async ({ request }) => {
  const cookie = issue();
  assert.equal(await signedIn(request, cookie), true);
  assert.equal((await request("/api/player/overview", { rawCookie: cookie })).status, 200);
  assert.equal((await signOut(request, cookie)).status, 204);
  assert.equal(await signedIn(request, cookie), false);
  assert.equal((await request("/api/player/overview", { rawCookie: cookie })).status, 401);
}));

test("logout also ends cookies that /api/me reissued for the same sign-in", () => withHttpApp(async ({ request }) => {
  const original = issue();
  const reissued = refreshed(await me(request, original)).split(";", 1)[0];
  assert.equal((await signOut(request, reissued)).status, 204);
  assert.equal(await signedIn(request, original), false);
  assert.equal(await signedIn(request, reissued), false);
}));

test("/api/me never extends a session past its original expiry", () => withHttpApp(async ({ request }) => {
  const exp = Date.now() + 2 * DAY;
  const header = refreshed(await me(request, legacyCookie({ exp })));
  assert.equal(decode(header.split(";", 1)[0]).exp, exp);
  const maxAge = Number(header.match(/Max-Age=(\d+)/)[1]);
  assert.ok(maxAge > 0 && maxAge <= (2 * DAY) / 1000, "the browser drops the cookie when the session ends");
}));

test("logging out of one sign-in leaves the account's other devices signed in", () => withHttpApp(async ({ request }) => {
  const laptop = issue();
  const phone = issue();
  assert.equal((await signOut(request, laptop)).status, 204);
  assert.equal(await signedIn(request, phone), true);
  assert.equal(await signedIn(request, issue()), true, "the player can sign in again");
}));

test("cookies from earlier releases still work, and logout ends their copies too", () => withHttpApp(async ({ request }) => {
  const copied = legacyCookie();
  const otherDevice = legacyCookie({ verifiedAt: Date.now() - 2 * DAY });
  const reissued = refreshed(await me(request, copied)).split(";", 1)[0];
  assert.equal((await signOut(request, reissued)).status, 204);
  assert.equal(await signedIn(request, copied), false);
  assert.equal(await signedIn(request, otherDevice), true);
}));

test("signing out without a session, or twice, still succeeds", () => withHttpApp(async ({ request }) => {
  const cookie = issue();
  for (const value of ["", "guild_session=forged.token", cookie, cookie]) {
    const response = await signOut(request, value);
    assert.equal(response.status, 204);
    assert.match(refreshed(response), /Max-Age=0/);
  }
}));

test("stored sign-outs hold no account or cookie data", () => withHttpApp(async ({ request }) => {
  const cookie = issue();
  await signOut(request, cookie);
  const stored = JSON.stringify(withGuildDatabase((db) => db.prepare("SELECT * FROM app_meta").all()));
  assert.equal(stored.includes(user.id), false);
  assert.equal(stored.includes(cookie.split("=")[1].slice(0, 40)), false);
}));

test("a copy that outlives the cookie used to log out stays signed out", () => withHttpApp(async ({ request }) => {
  const verifiedAt = Date.now() - DAY;
  const longer = legacyCookie({ verifiedAt, exp: Date.now() + 29 * DAY });
  await signOut(request, legacyCookie({ verifiedAt, exp: Date.now() + DAY }));
  // Another logout two days later removes only records no cookie can need.
  revokeSession("another-session", Date.now() + 2 * DAY);
  assert.equal(await signedIn(request, longer), false);
}));

test("records are removed once no copy can still be valid", () => withHttpApp(async () => {
  const revokedSessions = () => withGuildDatabase((db) => db.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key LIKE 'revoked_session:%'").get().count);
  const otherSettings = () => withGuildDatabase((db) => db.prepare("SELECT key, value FROM app_meta WHERE key NOT LIKE 'revoked_session:%' ORDER BY key").all());
  const settings = otherSettings();
  revokeSession("first", 1000);
  revokeSession("second", 1000 + MAX_SESSION_LIFETIME_MS - 1);
  assert.equal(revokedSessions(), 2);
  revokeSession("third", 1000 + MAX_SESSION_LIFETIME_MS);
  assert.equal(revokedSessions(), 2, "only the first has expired");
  assert.deepEqual(otherSettings(), settings, "other settings are untouched");
}));

test("malformed session IDs are rejected", () => withHttpApp(async ({ request }) => {
  for (const sessionId of ["", 7, null, {}, "x".repeat(101)]) {
    assert.equal(await signedIn(request, legacyCookie({ sessionId })), false, JSON.stringify(sessionId));
  }
}));

test("a session whose revocation cannot be checked is treated as signed out", () => {
  const original = console.error;
  console.error = () => {};
  try {
    // Hashing a missing ID throws, as a failed database read would.
    const req = { auth: { user, sessionId: undefined } };
    let continued = false;
    rejectRevokedSession(req, {}, () => { continued = true; });
    assert.equal(req.auth, null);
    assert.equal(continued, true);
  } finally {
    console.error = original;
  }
});

test("if logout cannot be recorded, the cookie is kept so the player can retry", async () => {
  const app = express();
  app.use((req, _res, next) => { req.auth = { user, sessionId: "kept" }; next(); });
  app.use(createDiscordAuthRouter({ revokeSessionImpl: () => { throw new Error("database is locked"); }, logger: { error() {} } }));
  const server = await new Promise((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/logout`, { method: "POST" });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "logout_unavailable" });
    assert.equal(response.headers.get("set-cookie"), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// -------------------------------------------------- Membership rechecks

async function recheck(status, body) {
  const events = { departed: [], sessions: [], logged: [] };
  const middleware = createDiscordSessionRefresher({
    env: { DISCORD_GUILD_ID: "223456789012345678", DISCORD_BOT_TOKEN: "bot-token", DISCORD_SESSION_REVERIFY_SECONDS: "60" },
    fetchImpl: async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    permissionResolver: () => [],
    markDeparted: async (id) => events.departed.push(id),
    upsertMember: async () => {},
    setSessionImpl: (_res, session) => events.sessions.push(session),
    logger: { error: (...args) => events.logged.push(args) },
  });
  const req = { auth: { user: { id: "323456789012345678", username: "rook" }, permissions: ["quests.edit"], homeServer: true, verifiedAt: 0 } };
  const res = { statusCode: 200, set() { return this; }, status(value) { this.statusCode = value; return this; }, json() { return this; } };
  let continued = false;
  await middleware(req, res, () => { continued = true; });
  return { events, req, status: res.statusCode, continued };
}

test("only Discord's Unknown Member (10007) marks a member as departed", async () => {
  const left = await recheck(404, { message: "Unknown Member", code: 10007 });
  assert.deepEqual(left.events.departed, ["323456789012345678"]);
  assert.equal(left.continued, true);
  assert.equal(left.req.auth.homeServer, false);
});

for (const [name, body] of [
  ["Unknown Guild (10004)", { message: "Unknown Guild", code: 10004 }],
  ["Unknown User (10013)", { message: "Unknown User", code: 10013 }],
  ["a general error (0)", { message: "404: Not Found", code: 0 }],
  ["no error code", { message: "Unknown Member" }],
  ["a code that is not a number", { code: "10007" }],
  ["a page that is not JSON", "<html>not found</html>"],
  ["an empty body", ""],
  ["JSON null", "null"],
]) {
  test(`a 404 with ${name} never marks a member as departed`, async () => {
    const result = await recheck(404, body);
    assert.deepEqual(result.events.departed, []);
    assert.deepEqual(result.events.sessions, []);
    assert.equal(result.continued, false, "it fails closed, like any other Discord failure");
    assert.equal(result.status, 503);
    assert.equal(result.req.auth.homeServer, true);
  });
}

test("a 10007 code on any status but 404 is a failure, not a departure", async () => {
  const result = await recheck(403, { code: 10007 });
  assert.deepEqual(result.events.departed, []);
  assert.equal(result.status, 503);
});

test("a recheck keeps the session's expiry", async () => {
  const events = [];
  const middleware = createDiscordSessionRefresher({
    env: { DISCORD_GUILD_ID: "223456789012345678", DISCORD_BOT_TOKEN: "bot-token" },
    fetchImpl: async () => new Response(JSON.stringify({ user: { id: "323456789012345678", username: "rook" }, roles: [] })),
    permissionResolver: () => [], upsertMember: async () => {}, setSessionImpl: (_res, session) => events.push(session),
  });
  const exp = Date.now() + DAY;
  const req = { auth: { user: { id: "323456789012345678", username: "rook" }, permissions: [], verifiedAt: 0, exp, sessionId: "kept" } };
  await middleware(req, {}, () => {});
  assert.equal(events[0].exp, exp);
  assert.equal(events[0].sessionId, "kept");
});
