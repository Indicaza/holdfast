import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolvePermissions } from "../src/Auth/permissionResolver.js";
import {
  requireAnyPermission,
  requireAuthenticated,
  requireGuildMember,
  requireHoldfastMember,
  requirePermission,
} from "../src/Auth/permissions.js";
import { closeGuildDatabase, withGuildDatabase } from "../src/Data/database.js";
import { seedGuildOperationsInDatabase } from "../src/Guild/guildDefaults.js";
import {
  updateGuildMemberRank,
  upsertGuildMember,
} from "../src/Guild/memberRepository.js";
import { HOLDFAST_GUILD_ID } from "../src/Guild/guildScope.js";

function response() {
  return {
    body: null,
    statusCode: 200,
    status(value) {
      this.statusCode = value;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
}

function preserve() {
  return {
    owners: process.env.GUILD_OWNER_DISCORD_IDS,
    admins: process.env.DISCORD_SITE_ADMIN_ROLE_IDS,
    questEditors: process.env.DISCORD_QUEST_EDITOR_ROLE_IDS,
    rewardEditors: process.env.DISCORD_REWARD_POLICY_ROLE_IDS,
    dataDir: process.env.GUILD_DATA_DIR,
    nodeEnv: process.env.NODE_ENV,
  };
}

function restore(previous) {
  const values = [
    ["GUILD_OWNER_DISCORD_IDS", previous.owners],
    ["DISCORD_SITE_ADMIN_ROLE_IDS", previous.admins],
    ["DISCORD_QUEST_EDITOR_ROLE_IDS", previous.questEditors],
    ["DISCORD_REWARD_POLICY_ROLE_IDS", previous.rewardEditors],
    ["GUILD_DATA_DIR", previous.dataDir],
    ["NODE_ENV", previous.nodeEnv],
  ];

  for (const [key, value] of values) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("owner receives all current GuildOS permissions", () => {
  const previous = preserve();

  try {
    process.env.GUILD_OWNER_DISCORD_IDS = "owner-one";
    process.env.DISCORD_SITE_ADMIN_ROLE_IDS = "";
    process.env.DISCORD_QUEST_EDITOR_ROLE_IDS = "";
    process.env.DISCORD_REWARD_POLICY_ROLE_IDS = "";

    assert.deepEqual(
      new Set(resolvePermissions("owner-one", [])),
      new Set([
        "site.admin",
        "quests.edit",
        "rewards.policy.edit",
      ]),
    );
  } finally {
    restore(previous);
  }
});

test("role permissions remain independent", () => {
  const previous = preserve();

  try {
    process.env.GUILD_OWNER_DISCORD_IDS = "";
    process.env.DISCORD_SITE_ADMIN_ROLE_IDS = "admin-role";
    process.env.DISCORD_QUEST_EDITOR_ROLE_IDS = "quest-role";
    process.env.DISCORD_REWARD_POLICY_ROLE_IDS = "reward-role";

    assert.deepEqual(
      resolvePermissions("member-one", ["quest-role"]),
      ["quests.edit"],
    );

    assert.deepEqual(
      resolvePermissions("member-one", ["reward-role"]),
      ["rewards.policy.edit"],
    );

    assert.deepEqual(
      new Set(resolvePermissions("member-one", ["admin-role"])),
      new Set(["site.admin", "quests.edit"]),
    );
  } finally {
    restore(previous);
  }
});

test("unrelated Discord roles grant no GuildOS permissions", () => {
  const previous = preserve();

  try {
    process.env.GUILD_OWNER_DISCORD_IDS = "";
    process.env.DISCORD_SITE_ADMIN_ROLE_IDS = "admin-role";
    process.env.DISCORD_QUEST_EDITOR_ROLE_IDS = "quest-role";
    process.env.DISCORD_REWARD_POLICY_ROLE_IDS = "reward-role";

    assert.deepEqual(resolvePermissions("member-one", ["other-role"]), []);
  } finally {
    restore(previous);
  }
});

test("permission resolution normalizes IDs and ignores malformed role collections", () => {
  const env = {
    GUILD_OWNER_DISCORD_IDS: " 123456789012345678,123456789012345678 ",
    DISCORD_SITE_ADMIN_ROLE_IDS: "223456789012345678",
    DISCORD_QUEST_EDITOR_ROLE_IDS: "323456789012345678",
    DISCORD_REWARD_POLICY_ROLE_IDS: "423456789012345678",
  };

  assert.deepEqual(
    new Set(resolvePermissions(123456789012345678n, [], env)),
    new Set(["site.admin", "quests.edit", "rewards.policy.edit"]),
  );
  assert.deepEqual(
    resolvePermissions("member", "223456789012345678", env),
    [],
  );
  assert.deepEqual(
    resolvePermissions(
      "member",
      [" 323456789012345678 ", "323456789012345678", null],
      env,
    ),
    ["quests.edit"],
  );
});

test("authentication middleware returns a stable 401 response", async () => {
  for (const auth of [null, {}, { user: {} }, { user: { id: " " } }]) {
    const req = { auth };
    const res = response();
    let nextCalls = 0;

    await requireAuthenticated(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: "authentication_required" });
  }
});

test("permission middleware rejects permission-shaped data without a user", async () => {
  const req = {
    auth: {
      permissions: ["site.admin"],
      verifiedAt: Date.now(),
    },
  };
  const res = response();

  await requirePermission("site.admin")(req, res, () => {
    throw new Error("request should not continue");
  });

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "authentication_required" });
});

test("permission middleware ignores stale session permissions and fails closed from database authority", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "";

    await upsertGuildMember({
      id: "323456789012345678",
      username: "recruit",
    });

    const req = {
      auth: {
        user: { id: "323456789012345678" },
        permissions: ["site.admin"],
        verifiedAt: Date.now(),
      },
    };
    const res = response();
    let nextCalls = 0;

    await requirePermission("site.admin")(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { error: "permission_required" });
    assert.deepEqual(req.auth.permissions, []);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("any-permission middleware rejects unauthenticated requests", async () => {
  const req = { auth: null };
  const res = response();
  let nextCalls = 0;

  await requireAnyPermission(["quests.create", "rewards.issue"])(
    req,
    res,
    () => {
      nextCalls += 1;
    },
  );

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "authentication_required" });
});

test("any-permission middleware admits one matching database capability", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "owner-one";

    await upsertGuildMember({ id: "owner-one", username: "owner" });
    await upsertGuildMember({
      id: "member-one",
      username: "corporal",
    });
    await updateGuildMemberRank("member-one", "Corporal", {
      guildId: HOLDFAST_GUILD_ID,
      actorMemberId: "owner-one",
    });

    const req = {
      auth: {
        user: { id: "member-one" },
        permissions: [],
        verifiedAt: Date.now(),
      },
    };
    const res = response();
    let nextCalls = 0;

    await requireAnyPermission([
      "rewards.issue",
      "quests.create",
    ])(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 1);
    assert.equal(res.statusCode, 200);
    assert.ok(req.auth.permissions.includes("quests.create"));
    assert.equal(req.auth.permissions.includes("rewards.issue"), false);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("any-permission middleware denies when none of the requested capabilities are granted", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "";

    await upsertGuildMember({
      id: "member-one",
      username: "recruit",
    });

    const req = {
      auth: {
        user: { id: "member-one" },
        permissions: ["quests.create"],
        verifiedAt: Date.now(),
      },
    };
    const res = response();
    let nextCalls = 0;

    await requireAnyPermission([
      "quests.create",
      "rewards.issue",
    ])(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { error: "permission_required" });
    assert.deepEqual(req.auth.permissions, []);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("permission middleware admits only authority granted by rank and billets", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "owner-one";

    await upsertGuildMember({ id: "owner-one", username: "owner" });
    await upsertGuildMember({
      id: "323456789012345678",
      username: "corporal",
    });
    await updateGuildMemberRank(
      "323456789012345678",
      "Corporal",
      { guildId: HOLDFAST_GUILD_ID, actorMemberId: "owner-one" },
    );

    const req = {
      auth: {
        user: { id: "323456789012345678" },
        permissions: [],
        verifiedAt: Date.now(),
      },
    };
    const allowed = response();
    let nextCalls = 0;

    await requirePermission("quests.edit")(req, allowed, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 1);
    assert.ok(req.auth.permissions.includes("quests.create"));
    assert.ok(req.auth.permissions.includes("quests.edit"));
    assert.equal(req.auth.permissions.includes("rewards.issue"), false);

    const denied = response();
    await requirePermission("site.admin")(req, denied, () => {
      throw new Error("request should not continue");
    });
    assert.equal(denied.statusCode, 403);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Holdfast-member middleware admits Holdfast's roster and turns away other accounts", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));
  const run = async (auth) => {
    const req = { auth: auth && { permissions: [], verifiedAt: Date.now(), ...auth } };
    const res = response();
    let nextCalls = 0;
    await requireHoldfastMember(req, res, () => {
      nextCalls += 1;
    });
    return { req, res, nextCalls };
  };

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "";

    const unauthenticated = await run(null);
    assert.equal(unauthenticated.res.statusCode, 401);
    assert.deepEqual(unauthenticated.res.body, { error: "authentication_required" });

    await upsertGuildMember({ id: "323456789012345678", username: "holdfast" });
    const member = await run({ user: { id: "323456789012345678" } });
    assert.equal(member.nextCalls, 1);
    assert.equal(member.req.auth.holdfastMember, true);
    assert.equal(member.req.auth.guild.slug, "holdfast");

    const outsider = await upsertGuildMember(
      { id: "423456789012345678", username: "outsider" },
      ["site.admin"],
      { homeServer: false },
    );
    assert.equal(outsider.status, "departed");
    assert.equal(outsider.departedAt, null);
    assert.deepEqual(outsider.permissions, []);
    const denied = await run({ user: { id: "423456789012345678" }, permissions: ["site.admin"] });
    assert.equal(denied.nextCalls, 0);
    assert.equal(denied.res.statusCode, 403);
    assert.deepEqual(denied.res.body, { error: "holdfast_membership_required" });
    assert.equal(denied.req.auth.guild, null);
    assert.deepEqual(denied.req.auth.permissions, []);

    // Leaving Holdfast's server records when, and leaves Holdfast.
    const left = await upsertGuildMember(
      { id: "323456789012345678", username: "holdfast" },
      [],
      { homeServer: false },
    );
    assert.equal(left.status, "departed");
    assert.ok(left.departedAt);
    assert.equal((await run({ user: { id: "323456789012345678" } })).res.statusCode, 403);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("guild middleware checks membership and authority in the request's guild", async () => {
  const previous = preserve();
  const directory = await mkdtemp(path.join(os.tmpdir(), "holdfast-permissions-"));
  const run = async (middleware, userId, guild) => {
    const req = { guild, auth: { user: { id: userId }, permissions: [], verifiedAt: Date.now() } };
    const res = response();
    let nextCalls = 0;
    await middleware(req, res, () => {
      nextCalls += 1;
    });
    return { req, res, nextCalls };
  };

  try {
    process.env.NODE_ENV = "test";
    process.env.GUILD_DATA_DIR = directory;
    process.env.GUILD_OWNER_DISCORD_IDS = "owner-one";

    await upsertGuildMember({ id: "owner-one", username: "owner" });
    await upsertGuildMember({ id: "outsider-one", username: "outsider" }, [], { homeServer: false });
    const ironpine = { id: "guild-ironpine", slug: "ironpine", name: "Ironpine" };
    withGuildDatabase((db) => {
      const now = new Date().toISOString();
      db.prepare("INSERT INTO guilds (id, slug, name, faction, region, realm, realm_type, owner_member_id, created_at, updated_at) VALUES (?, ?, ?, 'alliance', 'US', 'Stormrage', 'pvp', 'outsider-one', ?, ?)").run(ironpine.id, ironpine.slug, ironpine.name, now, now);
      seedGuildOperationsInDatabase(db, ironpine.id, now);
      db.prepare("INSERT INTO guild_memberships (guild_id, member_id, role, status, joined_at, rank) VALUES (?, 'outsider-one', 'owner', 'active', ?, 'Guild Master')").run(ironpine.id, now);
    });

    // Holdfast's configured owner is a stranger to Ironpine.
    const holdfastOwner = await run(requireGuildMember, "owner-one", ironpine);
    assert.equal(holdfastOwner.nextCalls, 0);
    assert.deepEqual(holdfastOwner.res.body, { error: "guild_membership_required" });
    assert.deepEqual(holdfastOwner.req.auth.permissions, []);
    const holdfastOwnerEdit = await run(requirePermission("quests.edit"), "owner-one", ironpine);
    assert.equal(holdfastOwnerEdit.res.statusCode, 403);

    // Ironpine's owner holds Ironpine's authority, and none of Holdfast's.
    const ironOwner = await run(requirePermission("quests.edit"), "outsider-one", ironpine);
    assert.equal(ironOwner.nextCalls, 1);
    assert.equal(ironOwner.req.auth.guildMember, true);
    assert.equal(ironOwner.req.auth.authority.isOwner, true);
    assert.equal((await run(requirePermission("site.admin"), "outsider-one", ironpine)).res.statusCode, 403);
    assert.equal((await run(requireAnyPermission(["quests.edit"]), "outsider-one", undefined)).res.statusCode, 403);
    assert.deepEqual((await run(requireGuildMember, "outsider-one", undefined)).res.body, { error: "holdfast_membership_required" });
    assert.equal((await run(requireGuildMember, "owner-one", undefined)).nextCalls, 1);
  } finally {
    restore(previous);
    closeGuildDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});
