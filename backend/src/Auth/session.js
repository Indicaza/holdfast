import crypto from "node:crypto";

const SESSION_COOKIE = "guild_session";
const OAUTH_STATE_COOKIE = "guild_oauth_state";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const OAUTH_STATE_MAX_AGE_SECONDS = 60 * 10;
const MAX_COOKIE_HEADER_LENGTH = 16 * 1024;
const MAX_SESSION_TOKEN_LENGTH = 3800;
const MAX_USER_ID_LENGTH = 100;
const MAX_PERMISSIONS = 50;
const MAX_PERMISSION_LENGTH = 100;
const MAX_SESSION_ID_LENGTH = 100;
const MAX_SESSION_CLOCK_SKEW_MS = 5 * 60 * 1000;
// The furthest ahead any accepted session can expire.
export const MAX_SESSION_LIFETIME_MS =
  SESSION_MAX_AGE_SECONDS * 1000 + MAX_SESSION_CLOCK_SKEW_MS;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function readCookie(header, name) {
  if (typeof header !== "string" || header.length > MAX_COOKIE_HEADER_LENGTH) {
    return null;
  }

  for (const rawPart of header.split(";")) {
    const part = rawPart.trim();
    const separatorIndex = part.indexOf("=");

    if (separatorIndex <= 0 || part.slice(0, separatorIndex).trim() !== name) {
      continue;
    }

    try {
      return decodeURIComponent(part.slice(separatorIndex + 1));
    } catch {
      return null;
    }
  }

  return null;
}

function serializeCookie(name, value, maxAgeSeconds) {
  const secure = process.env.NODE_ENV === "production" ? "Secure" : "";
  const expires =
    maxAgeSeconds === 0 ? "Expires=Thu, 01 Jan 1970 00:00:00 GMT" : "";

  return [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
    "Priority=High",
    expires,
    secure,
  ]
    .filter(Boolean)
    .join("; ");
}

function requireSessionSecret(env = process.env) {
  const secret = env.SESSION_SECRET;

  if (!secret) {
    throw new Error("SESSION_SECRET is required");
  }

  if (
    env.NODE_ENV === "production" &&
    Buffer.byteLength(secret, "utf8") < 32
  ) {
    throw new Error(
      "SESSION_SECRET must be at least 32 bytes in production",
    );
  }

  return secret;
}

export function signWithSessionSecret(payload, env = process.env) {
  return crypto
    .createHmac("sha256", requireSessionSecret(env))
    .update(payload)
    .digest("base64url");
}

export function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") {
    return false;
  }

  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);

  if (leftBytes.length !== rightBytes.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBytes, rightBytes);
}

function encodeSession(session) {
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  const token = `${payload}.${signWithSessionSecret(payload)}`;

  if (token.length > MAX_SESSION_TOKEN_LENGTH) {
    throw new Error("Session payload is too large");
  }

  return token;
}

function decodeBase64Url(value) {
  if (!value || !BASE64URL_PATTERN.test(value)) {
    return null;
  }

  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : null;
}

function isValidUserId(userId) {
  return (
    typeof userId === "string" &&
    Boolean(userId.trim()) &&
    userId.length <= MAX_USER_ID_LENGTH
  );
}

function areValidPermissions(permissions) {
  return (
    Array.isArray(permissions) &&
    permissions.length <= MAX_PERMISSIONS &&
    !permissions.some(
      (permission) =>
        typeof permission !== "string" ||
        !permission ||
        permission.length > MAX_PERMISSION_LENGTH,
    )
  );
}

function isValidSessionId(sessionId) {
  return (
    typeof sessionId === "string" &&
    Boolean(sessionId) &&
    sessionId.length <= MAX_SESSION_ID_LENGTH
  );
}

// Cookies from before sessions had IDs. The account and its verification time
// identify the sign-in: /api/me reissued cookies without changing either.
function legacySessionId(session) {
  return crypto
    .createHash("sha256")
    .update(`legacy-session:${session.user.id.trim()}:${session.verifiedAt ?? ""}`)
    .digest("base64url");
}

function validateSession(session) {
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    return null;
  }

  if (
    !session.user ||
    typeof session.user !== "object" ||
    Array.isArray(session.user) ||
    !isValidUserId(session.user.id)
  ) {
    return null;
  }

  if (!areValidPermissions(session.permissions)) {
    return null;
  }

  const now = Date.now();

  if (
    !Number.isSafeInteger(session.exp) ||
    session.exp <= now ||
    session.exp > now + MAX_SESSION_LIFETIME_MS
  ) {
    return null;
  }

  if (
    session.verifiedAt !== undefined &&
    (!Number.isFinite(session.verifiedAt) ||
      session.verifiedAt < 0 ||
      session.verifiedAt > now + MAX_SESSION_CLOCK_SKEW_MS)
  ) {
    return null;
  }

  if (session.sessionId !== undefined && !isValidSessionId(session.sessionId)) {
    return null;
  }

  return {
    ...session,
    sessionId: session.sessionId ?? legacySessionId(session),
    user: {
      ...session.user,
      id: session.user.id.trim(),
    },
    permissions: [...new Set(session.permissions)],
  };
}

function decodeSession(token) {
  if (
    typeof token !== "string" ||
    !token ||
    token.length > MAX_SESSION_TOKEN_LENGTH
  ) {
    return null;
  }

  const parts = token.split(".");

  if (parts.length !== 2) {
    return null;
  }

  const [payload, signature] = parts;
  const decodedPayload = decodeBase64Url(payload);

  if (
    !decodedPayload ||
    !decodeBase64Url(signature) ||
    !secureEqual(signWithSessionSecret(payload), signature)
  ) {
    return null;
  }

  try {
    return validateSession(JSON.parse(decodedPayload.toString("utf8")));
  } catch {
    return null;
  }
}

export function attachSession(req, res, next) {
  req.auth = decodeSession(readCookie(req.headers.cookie, SESSION_COOKIE));
  next();
}

// What a reissued cookie keeps from the session it replaces. Without these,
// setSession starts a new session.
export function continuedSession({ sessionId, exp }) {
  return { sessionId, exp };
}

export function setSession(res, sessionData) {
  if (!isValidUserId(sessionData?.user?.id)) {
    throw new Error("A session requires a user ID");
  }

  const permissions = Array.isArray(sessionData.permissions)
    ? sessionData.permissions
    : [];

  if (!areValidPermissions(permissions)) {
    throw new Error("Session permissions are invalid");
  }

  const now = Date.now();
  const latestExpiry = now + SESSION_MAX_AGE_SECONDS * 1000;
  const expiresAt = Number.isSafeInteger(sessionData.exp)
    ? Math.min(sessionData.exp, latestExpiry)
    : latestExpiry;
  const session = {
    ...sessionData,
    sessionId: sessionData.sessionId ?? crypto.randomUUID(),
    user: {
      ...sessionData.user,
      id: sessionData.user.id.trim(),
    },
    permissions: [...new Set(permissions)],
    exp: expiresAt,
  };

  res.append(
    "Set-Cookie",
    serializeCookie(
      SESSION_COOKIE,
      encodeSession(session),
      Math.max(0, Math.floor((expiresAt - now) / 1000)),
    ),
  );
}

export function clearSession(res) {
  res.append("Set-Cookie", serializeCookie(SESSION_COOKIE, "", 0));
}

export function setOAuthState(res, state) {
  res.append(
    "Set-Cookie",
    serializeCookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_MAX_AGE_SECONDS),
  );
}

export function readOAuthState(req) {
  return readCookie(req.headers.cookie, OAUTH_STATE_COOKIE);
}

export function clearOAuthState(res) {
  res.append("Set-Cookie", serializeCookie(OAUTH_STATE_COOKIE, "", 0));
}
