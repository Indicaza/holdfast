import { Router } from "express";

import { requireAuthenticated } from "../Auth/permissions.js";
import { createRateLimiter, requireTrustedMutationOrigin } from "../Security/httpSecurity.js";
import { createAccessToken, listAccessTokens, revokeAccessToken } from "./services/accessTokenService.js";
import { ServiceError, createActorContext } from "./services/context.js";

// Mounted at /api/account/access-tokens: the signed-in player's personal
// access tokens for the MCP endpoint. A thin adapter over
// accessTokenService.js; the session's account is the only one it can name.
export function createAccessTokenRouter() {
  const router = Router();
  router.use(createRateLimiter({ name: "access-tokens", windowMs: 60_000, max: 60, key: (req) => req.auth?.user?.id }), requireAuthenticated, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const ctxOf = (req) => createActorContext({ memberId: req.auth.user.id, via: "session" });
  const respond = (run, status = 200) => (req, res) => {
    try {
      res.status(status).json(run(req));
    } catch (error) {
      if (error instanceof ServiceError) {
        res.status(error.status).json({ error: error.code, message: error.message });
        return;
      }
      console.error("Access token request failed", error);
      res.status(500).json({ error: "access_tokens_unavailable" });
    }
  };

  router.get("/", respond((req) => listAccessTokens(ctxOf(req))));
  router.post("/", requireTrustedMutationOrigin, respond((req) => createAccessToken(ctxOf(req), {
    name: req.body?.name,
    scopes: req.body?.scopes,
    expiresInDays: req.body?.expiresInDays,
  }), 201));
  router.delete("/:tokenId", requireTrustedMutationOrigin, respond((req) => revokeAccessToken(ctxOf(req), { tokenId: req.params.tokenId })));
  return router;
}
