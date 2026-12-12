// Bearer authentication for /mcp. Phase 1 accepts personal access tokens
// (gwp_…). Phase 2 (a later PR) adds OAuth 2.1 access tokens as one more
// verifier in VERIFIERS, and points WWW-Authenticate at RFC 9728 metadata
// through `resourceMetadataUrl`; nothing else here changes.
//
// A verifier is (token) → AuthInfo | null, where AuthInfo is the SDK's
// shape: { token, clientId, scopes, expiresAt?, extra: { memberId, via } }.
// The raw token never leaves this module: AuthInfo.token is the token's id.

import { authenticateAccessToken, TOKEN_PREFIX } from "../CombatLab/services/accessTokenService.js";

export function personalAccessTokenVerifier(token) {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const principal = authenticateAccessToken(token);
  if (!principal) return null;
  return {
    token: principal.tokenId,
    clientId: `pat:${principal.tokenId}`,
    scopes: principal.scopes,
    ...(principal.expiresAt ? { expiresAt: principal.expiresAt } : {}),
    extra: { memberId: principal.memberId, via: "pat", tokenId: principal.tokenId },
  };
}

export const VERIFIERS = Object.freeze([personalAccessTokenVerifier]);

function challenge({ error, description, resourceMetadataUrl }) {
  const parts = ['Bearer realm="guildweaver"'];
  if (resourceMetadataUrl) parts.push(`resource_metadata="${resourceMetadataUrl}"`);
  if (error) parts.push(`error="${error}"`, `error_description="${description}"`);
  return parts.join(", ");
}

// Express middleware: sets req.mcpAuth (AuthInfo) or answers 401 with a
// WWW-Authenticate challenge. Never reads cookies: a browser session is not
// an MCP credential.
export function requireMcpBearer({ verifiers = VERIFIERS, resourceMetadataUrl = null } = {}) {
  return (req, res, next) => {
    const header = req.get("Authorization") || "";
    const match = /^Bearer[ ]+([^\s]{1,512})$/i.exec(header.trim());
    const reject = (error, description) => {
      res.set("WWW-Authenticate", challenge({ error, description, resourceMetadataUrl }));
      res.status(401).json({ error: error || "unauthorized", error_description: description || "A bearer token is required." });
    };
    if (!match) {
      reject(header ? "invalid_request" : null, header ? "The Authorization header must be \"Bearer <token>\"." : null);
      return;
    }
    let authInfo = null;
    try {
      for (const verify of verifiers) {
        authInfo = verify(match[1]);
        if (authInfo) break;
      }
    } catch (error) {
      console.error("MCP token verification failed", error);
      res.status(503).json({ error: "temporarily_unavailable" });
      return;
    }
    if (!authInfo) {
      reject("invalid_token", "The token is unknown, revoked or expired.");
      return;
    }
    req.mcpAuth = authInfo;
    next();
  };
}
