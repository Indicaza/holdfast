import crypto from "node:crypto";
import { Router } from "express";

import { publicWebsiteUrl } from "../Config/environment.js";
import { upsertGuildMember } from "../Guild/memberRepository.js";
import { resolvePermissions } from "./permissionResolver.js";
import {
  clearOAuthState,
  clearSession,
  readOAuthState,
  secureEqual,
  setOAuthState,
  setSession,
  signWithSessionSecret,
} from "./session.js";
import { revokeSession } from "./sessionRevocation.js";

const DISCORD_API_URL = "https://discord.com/api/v10";
const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const DISCORD_TOKEN_URL = `${DISCORD_API_URL}/oauth2/token`;
const DEFAULT_RETURN_TO = "/";
const MEMBER_MODE = "member";
const RECRUIT_MODE = "recruit";
const DISCORD_ID_PATTERN = /^\d{17,20}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const OAUTH_STATE_FUTURE_SKEW_MS = 60 * 1000;
const MAX_OAUTH_STATE_LENGTH = 4096;
const MAX_RETURN_TO_LENGTH = 2048;
const DISCORD_REQUEST_TIMEOUT_MS = 10_000;

function configuredValue(value) {
  return String(value || "").trim();
}

function readDiscordConfig(env = process.env) {
  const frontendUrl = publicWebsiteUrl(env);

  return {
    clientId: configuredValue(env.DISCORD_CLIENT_ID),
    clientSecret: configuredValue(env.DISCORD_CLIENT_SECRET),
    guildId: configuredValue(env.DISCORD_GUILD_ID),
    botToken: configuredValue(env.DISCORD_BOT_TOKEN),
    recruitRoleId: configuredValue(env.DISCORD_RECRUIT_ROLE_ID),
    frontendUrl,
    redirectUri:
      configuredValue(env.DISCORD_REDIRECT_URI) ||
      `${frontendUrl}/api/auth/discord/callback`,
  };
}

export function discordAuthConfigurationProblems(env = process.env) {
  const discordConfig = readDiscordConfig(env);
  const missing = [];

  if (!discordConfig.clientId) missing.push("DISCORD_CLIENT_ID");
  if (!discordConfig.clientSecret) missing.push("DISCORD_CLIENT_SECRET");
  if (!discordConfig.guildId) missing.push("DISCORD_GUILD_ID");
  if (!discordConfig.botToken) missing.push("DISCORD_BOT_TOKEN");
  if (!configuredValue(env.SESSION_SECRET)) missing.push("SESSION_SECRET");

  return missing;
}

function requireDiscordConfig(env = process.env) {
  const discordConfig = readDiscordConfig(env);
  const missing = discordAuthConfigurationProblems(env);

  if (missing.length) {
    throw new Error(`Missing auth configuration: ${missing.join(", ")}`);
  }

  return discordConfig;
}

export function safeReturnTo(value) {
  if (
    typeof value !== "string" ||
    value.length > MAX_RETURN_TO_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !value.startsWith("/") ||
    value.startsWith("//")
  ) {
    return DEFAULT_RETURN_TO;
  }

  try {
    const base = new URL("https://guild.local");
    const url = new URL(value, base);

    if (url.origin !== base.origin || url.username || url.password) {
      return DEFAULT_RETURN_TO;
    }

    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return DEFAULT_RETURN_TO;
  }
}

function normalizeSignInMode(value) {
  return value === RECRUIT_MODE ? RECRUIT_MODE : MEMBER_MODE;
}

function signOAuthState(payload, env) {
  return signWithSessionSecret(`oauth-state:${payload}`, env);
}

function encodeOAuthState(nonce, returnTo, mode, env, now) {
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      nonce,
      returnTo: safeReturnTo(returnTo),
      mode: normalizeSignInMode(mode),
      issuedAt: now,
    }),
  ).toString("base64url");

  return `${payload}.${signOAuthState(payload, env)}`;
}

function decodeOAuthState(value, env, now) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_OAUTH_STATE_LENGTH
  ) {
    return null;
  }

  try {
    const parts = value.split(".");

    if (parts.length !== 2) {
      return null;
    }

    const [payload, signature] = parts;

    if (
      !BASE64URL_PATTERN.test(payload) ||
      !BASE64URL_PATTERN.test(signature) ||
      !secureEqual(signOAuthState(payload, env), signature)
    ) {
      return null;
    }

    const decodedPayload = Buffer.from(payload, "base64url");

    if (decodedPayload.toString("base64url") !== payload) {
      return null;
    }

    const state = JSON.parse(decodedPayload.toString("utf8"));

    if (
      state?.version !== 1 ||
      typeof state.nonce !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(state.nonce) ||
      state.returnTo !== safeReturnTo(state.returnTo) ||
      ![MEMBER_MODE, RECRUIT_MODE].includes(state.mode) ||
      !Number.isSafeInteger(state.issuedAt) ||
      state.issuedAt > now + OAUTH_STATE_FUTURE_SKEW_MS ||
      now - state.issuedAt > OAUTH_STATE_MAX_AGE_MS
    ) {
      return null;
    }

    return state;
  } catch {
    return null;
  }
}

function destinationUrl(frontendUrl, returnTo, authResult) {
  const url = new URL(safeReturnTo(returnTo), frontendUrl);

  if (authResult) {
    url.searchParams.set("auth", authResult);
  }

  return url.toString();
}

function onboardingUrl(frontendUrl, returnTo, authResult) {
  const url = new URL("/join", frontendUrl);
  const safeDestination = safeReturnTo(returnTo);

  if (safeDestination !== DEFAULT_RETURN_TO) {
    url.searchParams.set("returnTo", safeDestination);
  }

  if (authResult) {
    url.searchParams.set("auth", authResult);
  }

  return url.toString();
}

function signInResultUrl(frontendUrl, mode, returnTo, authResult) {
  return mode === RECRUIT_MODE
    ? onboardingUrl(frontendUrl, returnTo, authResult)
    : destinationUrl(frontendUrl, returnTo, authResult);
}

// Reads the rest of the body so the connection can be reused.
async function drainResponseBody(response) {
  try {
    await response.text();
  } catch {
    // Draining is best-effort.
  }
}

async function createDiscordResponseError(response, messagePrefix) {
  // Never copy an upstream Discord response body into application errors or
  // client output.
  await drainResponseBody(response);

  const error = new Error(`${messagePrefix} with ${response.status}`);
  error.status = response.status;
  error.discordRequestId =
    response.headers?.get?.("x-ratelimit-bucket") ||
    response.headers?.get?.("x-request-id") ||
    null;
  return error;
}

function withDiscordDeadline(options = {}) {
  if (options.signal) {
    return options;
  }

  return {
    ...options,
    signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
  };
}

async function discordUserRequest(
  fetchImpl,
  path,
  accessToken,
  { allowNotFound = false } = {},
) {
  const response = await fetchImpl(`${DISCORD_API_URL}${path}`, withDiscordDeadline({
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  }));

  if (allowNotFound && response.status === 404) {
    await drainResponseBody(response);
    return null;
  }

  if (!response.ok) {
    throw await createDiscordResponseError(response, "Discord user request failed");
  }

  return response.json();
}

async function discordBotRequest(fetchImpl, path, botToken, options = {}) {
  const response = await fetchImpl(`${DISCORD_API_URL}${path}`, withDiscordDeadline({
    ...options,
    headers: {
      Authorization: `Bot ${botToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  }));

  if (!response.ok) {
    throw await createDiscordResponseError(response, "Discord bot request failed");
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

async function exchangeAuthorizationCode(fetchImpl, code, discordConfig) {
  const body = new URLSearchParams({
    client_id: discordConfig.clientId,
    client_secret: discordConfig.clientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: discordConfig.redirectUri,
  });

  const response = await fetchImpl(DISCORD_TOKEN_URL, withDiscordDeadline({
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  }));

  if (!response.ok) {
    throw await createDiscordResponseError(response, "Discord token exchange failed");
  }

  const token = await response.json();

  if (
    !token ||
    typeof token !== "object" ||
    typeof token.access_token !== "string" ||
    !token.access_token
  ) {
    throw new Error("Discord token response was invalid");
  }

  return token;
}

async function fetchCurrentGuildMember(fetchImpl, guildId, accessToken) {
  const member = await discordUserRequest(
    fetchImpl,
    `/users/@me/guilds/${guildId}/member`,
    accessToken,
    { allowNotFound: true },
  );

  return validateGuildMember(member);
}

async function addGuildMember(fetchImpl, userId, accessToken, discordConfig) {
  const addedMember = await discordBotRequest(
    fetchImpl,
    `/guilds/${discordConfig.guildId}/members/${userId}`,
    discordConfig.botToken,
    {
      method: "PUT",
      body: JSON.stringify({
        access_token: accessToken,
        ...(discordConfig.recruitRoleId
          ? { roles: [discordConfig.recruitRoleId] }
          : {}),
      }),
    },
  );

  if (addedMember) {
    return validateGuildMember(addedMember);
  }

  return fetchCurrentGuildMember(fetchImpl, discordConfig.guildId, accessToken);
}

function discordAvatarUrl(user) {
  if (!user?.id || !user?.avatar) {
    return null;
  }

  return `https://cdn.discordapp.com/avatars/${encodeURIComponent(user.id)}/${encodeURIComponent(user.avatar)}.png?size=128`;
}

function isValidDiscordUser(value) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.id === "string" &&
    DISCORD_ID_PATTERN.test(value.id) &&
    typeof value.username === "string" &&
    value.username.length > 0 &&
    value.username.length <= 100
  );
}

function readRoleIds(member) {
  if (!Array.isArray(member?.roles)) {
    return [];
  }

  return [...new Set(member.roles.filter((role) => DISCORD_ID_PATTERN.test(role)))];
}

function validateGuildMember(member) {
  if (member === null) {
    return null;
  }

  if (
    !member ||
    typeof member !== "object" ||
    Array.isArray(member) ||
    !Array.isArray(member.roles)
  ) {
    throw new Error("Discord guild member response was invalid");
  }

  return member;
}

export function createDiscordAuthRouter({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  randomBytes = crypto.randomBytes,
  upsertMember = upsertGuildMember,
  permissionResolver = resolvePermissions,
  setSessionImpl = setSession,
  revokeSessionImpl = revokeSession,
  logger = console,
} = {}) {
  const router = Router();

  router.get("/discord/server", (req, res) => {
    const guildId = readDiscordConfig(env).guildId;

    res.set("Cache-Control", "no-store");

    if (!DISCORD_ID_PATTERN.test(guildId)) {
      res.status(503).json({ error: "discord_not_configured" });
      return;
    }

    res.json({
      appUrl: `discord://-/channels/${guildId}`,
      webUrl: `https://discord.com/channels/${guildId}`,
    });
  });

  router.get("/discord", (req, res) => {
    const mode = normalizeSignInMode(req.query.mode);
    let discordConfig;

    try {
      discordConfig = requireDiscordConfig(env);
    } catch (error) {
      logger.error(error.message);
      res.status(503).json({ error: "auth_not_configured" });
      return;
    }

    const nonce = randomBytes(32).toString("base64url");
    const state = encodeOAuthState(nonce, req.query.returnTo, mode, env, now());
    const scopes =
      mode === RECRUIT_MODE
        ? "identify guilds.members.read guilds.join"
        : "identify guilds.members.read";
    const params = new URLSearchParams({
      client_id: discordConfig.clientId,
      response_type: "code",
      redirect_uri: discordConfig.redirectUri,
      scope: scopes,
      state,
    });

    setOAuthState(res, nonce);
    res.redirect(`${DISCORD_AUTHORIZE_URL}?${params.toString()}`);
  });

  router.get("/discord/callback", async (req, res) => {
    const discordConfig = readDiscordConfig(env);
    const expectedNonce = readOAuthState(req);
    const encodedState =
      typeof req.query.state === "string" ? req.query.state : "";
    const oauthState = decodeOAuthState(encodedState, env, now());
    const returnTo = safeReturnTo(oauthState?.returnTo);
    const mode = normalizeSignInMode(oauthState?.mode);
    const code = typeof req.query.code === "string" ? req.query.code : "";

    clearOAuthState(res);

    if (
      !expectedNonce ||
      !oauthState?.nonce ||
      !secureEqual(expectedNonce, oauthState.nonce)
    ) {
      res.redirect(
        destinationUrl(discordConfig.frontendUrl, DEFAULT_RETURN_TO, "invalid-state"),
      );
      return;
    }

    if (typeof req.query.error === "string" && req.query.error) {
      res.redirect(
        signInResultUrl(discordConfig.frontendUrl, mode, returnTo, "cancelled"),
      );
      return;
    }

    if (!code) {
      res.redirect(destinationUrl(discordConfig.frontendUrl, returnTo, "missing-code"));
      return;
    }

    try {
      const validatedConfig = requireDiscordConfig(env);
      const token = await exchangeAuthorizationCode(fetchImpl, code, validatedConfig);
      const user = await discordUserRequest(
        fetchImpl,
        "/users/@me",
        token.access_token,
      );

      if (!isValidDiscordUser(user)) {
        throw new Error("Discord user response was invalid");
      }

      let member = await fetchCurrentGuildMember(
        fetchImpl,
        validatedConfig.guildId,
        token.access_token,
      );

      // Recruits join Holdfast's server. Anyone else not in it signs in with
      // an account that has no guild, and never with Holdfast permissions.
      if (!member && mode === RECRUIT_MODE) {
        try {
          member = await addGuildMember(
            fetchImpl,
            user.id,
            token.access_token,
            validatedConfig,
          );
        } catch (error) {
          error.authCode = "join-failed";
          throw error;
        }
      }

      if (!member && mode === RECRUIT_MODE) {
        const error = new Error("Discord member join completed but member lookup failed");
        error.authCode = "join-failed";
        throw error;
      }

      const homeServer = Boolean(member);
      const permissions = homeServer
        ? permissionResolver(user.id, readRoleIds(member))
        : [];
      const sessionUser = {
        id: user.id,
        username: user.username,
        globalName:
          typeof user.global_name === "string" ? user.global_name : null,
        avatarUrl: discordAvatarUrl(user),
        guildNickname: typeof member?.nick === "string" ? member.nick : null,
        guildJoinedAt:
          typeof member?.joined_at === "string" ? member.joined_at : null,
      };

      await upsertMember(sessionUser, permissions, { homeServer });

      setSessionImpl(res, {
        user: sessionUser,
        permissions,
        homeServer,
        verifiedAt: now(),
      });

      res.redirect(
        signInResultUrl(validatedConfig.frontendUrl, mode, returnTo, "connected"),
      );
    } catch (error) {
      logger.error("Discord authentication failed", error);
      const authResult = error.authCode || "failed";
      res.redirect(
        signInResultUrl(discordConfig.frontendUrl, mode, returnTo, authResult),
      );
    }
  });

  router.post("/logout", (req, res) => {
    if (req.auth) {
      try {
        revokeSessionImpl(req.auth.sessionId);
      } catch (error) {
        // The cookie stays, so the player can try again: without it, the
        // session's copies could not be ended.
        logger.error("Unable to revoke the session", error);
        res.status(503).json({ error: "logout_unavailable" });
        return;
      }
    }

    clearSession(res);
    res.status(204).end();
  });

  return router;
}
