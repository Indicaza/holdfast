import {
  markGuildMemberDeparted,
  upsertGuildMember,
} from "../Guild/memberRepository.js";
import { resolvePermissions } from "./permissionResolver.js";
import { continuedSession, setSession } from "./session.js";

const DISCORD_API_URL = "https://discord.com/api/v10";
// Discord's "Unknown member". Its other 404s, such as "Unknown guild" (10004),
// can mean a wrong server ID or a removed bot, not that the member left.
const DISCORD_UNKNOWN_MEMBER_CODE = 10007;
const DEFAULT_REVERIFY_SECONDS = 30 * 24 * 60 * 60;
const MIN_REVERIFY_SECONDS = 60;
const MAX_REVERIFY_SECONDS = DEFAULT_REVERIFY_SECONDS;
const DISCORD_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_MAX_ENTRIES = 1000;

function reverifyIntervalMilliseconds(env) {
  const configured = Number(env.DISCORD_SESSION_REVERIFY_SECONDS);
  const candidate =
    Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_REVERIFY_SECONDS;
  const seconds = Math.min(
    MAX_REVERIFY_SECONDS,
    Math.max(MIN_REVERIFY_SECONDS, candidate),
  );

  return seconds * 1000;
}

function readDiscordConfig(env) {
  return {
    guildId: String(env.DISCORD_GUILD_ID || "").trim(),
    botToken: String(env.DISCORD_BOT_TOKEN || "").trim(),
  };
}

function discordAvatarUrl(user) {
  if (!user?.id || !user?.avatar) {
    return null;
  }

  return `https://cdn.discordapp.com/avatars/${encodeURIComponent(user.id)}/${encodeURIComponent(user.avatar)}.png?size=128`;
}

function sessionUserFromMember(member, fallbackUser) {
  const user = member.user;

  return {
    id: user.id,
    username:
      typeof user.username === "string" && user.username
        ? user.username
        : fallbackUser?.username || "member",
    globalName:
      typeof user.global_name === "string"
        ? user.global_name
        : fallbackUser?.globalName || null,
    avatarUrl: discordAvatarUrl(user) || fallbackUser?.avatarUrl || null,
    guildNickname: typeof member.nick === "string" ? member.nick : null,
    guildJoinedAt:
      typeof member.joined_at === "string"
        ? member.joined_at
        : fallbackUser?.guildJoinedAt || null,
  };
}

// Discord's JSON error code, or null. Reading the body also lets the
// connection be reused. Nothing else from it is kept.
async function readDiscordErrorCode(response) {
  try {
    const body = await response.json();
    return Number.isInteger(body?.code) ? body.code : null;
  } catch {
    return null;
  }
}

async function fetchGuildMember(userId, { env, fetchImpl }) {
  const discordConfig = readDiscordConfig(env);

  if (!discordConfig.guildId || !discordConfig.botToken) {
    const error = new Error(
      "DISCORD_GUILD_ID and DISCORD_BOT_TOKEN are required for session revalidation",
    );
    error.code = "discord_revalidation_not_configured";
    throw error;
  }

  const response = await fetchImpl(
    `${DISCORD_API_URL}/guilds/${encodeURIComponent(discordConfig.guildId)}/members/${encodeURIComponent(userId)}`,
    {
      headers: {
        Authorization: `Bot ${discordConfig.botToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    },
  );

  if (!response.ok) {
    const discordErrorCode = await readDiscordErrorCode(response);

    if (
      response.status === 404 &&
      discordErrorCode === DISCORD_UNKNOWN_MEMBER_CODE
    ) {
      return null;
    }

    const error = new Error(
      `Discord membership verification failed with ${response.status}`,
    );
    error.code = "discord_revalidation_failed";
    error.status = response.status;
    error.discordErrorCode = discordErrorCode;
    error.discordRequestId =
      response.headers?.get?.("x-ratelimit-bucket") ||
      response.headers?.get?.("x-request-id") ||
      null;
    throw error;
  }

  const member = await response.json();

  if (
    !member ||
    typeof member !== "object" ||
    Array.isArray(member) ||
    !member.user ||
    typeof member.user !== "object" ||
    typeof member.user.id !== "string" ||
    member.user.id !== String(userId) ||
    !Array.isArray(member.roles)
  ) {
    const error = new Error("Discord membership response was invalid");
    error.code = "discord_revalidation_invalid_response";
    throw error;
  }

  return member;
}

export function createDiscordSessionRefresher({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  permissionResolver,
  markDeparted = markGuildMemberDeparted,
  upsertMember = upsertGuildMember,
  setSessionImpl = setSession,
  cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  logger = console,
} = {}) {
  const verificationCache = new Map();
  const verificationInFlight = new Map();
  const resolveMemberPermissions =
    permissionResolver ||
    ((userId, roleIds) => resolvePermissions(userId, roleIds, env));
  const maximumCacheEntries = Math.max(1, Number(cacheMaxEntries) || 1);

  // Re-inserting an entry makes it the newest, so the cache evicts the least
  // recently used account first.
  function cacheVerification(userId, result) {
    verificationCache.delete(userId);
    verificationCache.set(userId, result);

    while (verificationCache.size > maximumCacheEntries) {
      const oldestKey = verificationCache.keys().next().value;
      verificationCache.delete(oldestKey);
    }
  }

  async function verifyMembership(userId, fallbackUser) {
    const cachedVerification = verificationCache.get(userId);
    const currentTime = now();

    if (
      cachedVerification &&
      currentTime - cachedVerification.verifiedAt < reverifyIntervalMilliseconds(env)
    ) {
      cacheVerification(userId, cachedVerification);
      return cachedVerification;
    }

    verificationCache.delete(userId);

    if (verificationInFlight.has(userId)) {
      return verificationInFlight.get(userId);
    }

    const verification = (async () => {
      const member = await fetchGuildMember(userId, { env, fetchImpl });
      const verifiedAt = now();

      if (!member) {
        const result = {
          member: null,
          permissions: [],
          sessionUser: fallbackUser,
          verifiedAt,
        };

        cacheVerification(userId, result);
        return result;
      }

      const sessionUser = sessionUserFromMember(member, fallbackUser);
      const resolvedPermissions = resolveMemberPermissions(
        sessionUser.id,
        member.roles,
      );
      const permissions = Array.isArray(resolvedPermissions)
        ? [
            ...new Set(
              resolvedPermissions.filter(
                (permission) =>
                  typeof permission === "string" && Boolean(permission),
              ),
            ),
          ]
        : [];
      const result = {
        member,
        permissions,
        sessionUser,
        verifiedAt,
      };

      cacheVerification(userId, result);
      return result;
    })();

    verificationInFlight.set(userId, verification);

    try {
      return await verification;
    } finally {
      verificationInFlight.delete(userId);
    }
  }

  function isVerificationFresh(auth) {
    const verifiedAt = Number(auth?.verifiedAt);
    const age = now() - verifiedAt;

    return (
      Number.isFinite(verifiedAt) &&
      verifiedAt > 0 &&
      age >= 0 &&
      age < reverifyIntervalMilliseconds(env)
    );
  }

  return async function refreshDiscordSessionIfNeeded(req, res, next) {
    const rawUserId = req.auth?.user?.id;

    if (
      typeof rawUserId !== "string" ||
      !rawUserId.trim() ||
      isVerificationFresh(req.auth)
    ) {
      next();
      return;
    }

    const userId = rawUserId.trim();

    try {
      const verification = await verifyMembership(userId, req.auth.user);

      // Leaving Holdfast's server leaves Holdfast but keeps the account: the
      // player stays signed in with no Holdfast permissions.
      if (!verification.member) {
        if (req.auth.homeServer !== false) {
          await markDeparted(userId);
        }

        req.auth = {
          ...continuedSession(req.auth),
          user: verification.sessionUser,
          permissions: [],
          homeServer: false,
          verifiedAt: verification.verifiedAt,
        };
        setSessionImpl(res, req.auth);
        next();
        return;
      }

      req.auth = {
        ...continuedSession(req.auth),
        user: verification.sessionUser,
        permissions: verification.permissions,
        homeServer: true,
        verifiedAt: verification.verifiedAt,
      };

      await upsertMember(verification.sessionUser, verification.permissions, { homeServer: true });

      setSessionImpl(res, req.auth);
      next();
    } catch (error) {
      logger.error("Discord session revalidation failed", error);
      res.set("Cache-Control", "no-store");
      res.set("Retry-After", "5");
      res.status(503).json({
        error: "membership_verification_unavailable",
      });
    }
  };
}

export const refreshDiscordSessionIfNeeded = createDiscordSessionRefresher();
