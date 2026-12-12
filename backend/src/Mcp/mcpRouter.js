// /mcp: the Guildweaver MCP endpoint (Streamable HTTP, stateless). Mounted
// before the site's session and CORS middleware: it authenticates only with
// bearer tokens and never reads the session cookie.
//
// Order: Origin check (the spec requires rejecting foreign browser origins;
// clients that send no Origin, like Claude Code, pass) → per-address limit →
// JSON body → bearer token → per-token limit on tool calls → the SDK.

import { Readable } from "node:stream";
import express, { Router } from "express";

import { createRateLimiter, trustedOrigins } from "../Security/httpSecurity.js";
import { requireMcpBearer } from "./bearerAuth.js";
import { createGuildweaverMcpHandler } from "./server.js";

const LOCALHOST = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ALLOWED_HEADERS = "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID";
const EXPOSED_HEADERS = "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After";

function originOf(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

// The site itself, TRUSTED_ORIGINS, MCP_ALLOWED_ORIGINS (e.g. a hosted MCP
// Inspector), and outside production any localhost origin.
export function mcpOriginAllowed(origin, env = process.env) {
  const url = originOf(origin);
  if (!url) return false;
  if (trustedOrigins().has(url.origin)) return true;
  const extra = String(env.MCP_ALLOWED_ORIGINS || "").split(",").map((entry) => originOf(entry.trim())?.origin).filter(Boolean);
  if (extra.includes(url.origin)) return true;
  return env.NODE_ENV !== "production" && LOCALHOST.has(url.hostname);
}

function originGuard(req, res, next) {
  const origin = req.get("Origin");
  if (origin !== undefined) {
    if (!mcpOriginAllowed(origin)) {
      res.status(403).json({ jsonrpc: "2.0", error: { code: -32600, message: "Origin not allowed" }, id: null });
      return;
    }
    res.set({ "Access-Control-Allow-Origin": new URL(origin).origin, Vary: "Origin", "Access-Control-Expose-Headers": EXPOSED_HEADERS });
    if (req.method === "OPTIONS") {
      res.set({ "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": ALLOWED_HEADERS, "Access-Control-Max-Age": "600" });
      res.status(204).end();
      return;
    }
  }
  next();
}

const isToolCall = (body) => (Array.isArray(body) ? body : [body]).some((message) => message?.method === "tools/call");

// Serves one request with the SDK's web-standard handler: an Express
// request in, a fetch Response streamed back out (JSON or SSE).
function nodeBridge(handler) {
  return async (req, res, next) => {
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
      }
      const hasBody = req.method === "POST" && req.body !== undefined;
      const request = new Request(`${req.protocol}://${req.get("host") || "localhost"}${req.originalUrl}`, {
        method: req.method, headers, signal: abort.signal, ...(hasBody ? { body: JSON.stringify(req.body) } : {}),
      });
      const response = await handler.fetch(request, { authInfo: req.mcpAuth, ...(hasBody ? { parsedBody: req.body } : {}) });
      res.status(response.status);
      response.headers.forEach((value, name) => res.setHeader(name, value));
      res.setHeader("Cache-Control", "no-store");
      if (!response.body) {
        res.end();
        return;
      }
      res.flushHeaders?.();
      Readable.fromWeb(response.body).on("error", () => res.destroy()).pipe(res);
    } catch (error) {
      if (abort.signal.aborted) return;
      next(error);
    }
  };
}

export function createMcpRouter({ callsPerMinute = 60, requestsPerMinute = 300, verifiers, handler = createGuildweaverMcpHandler() } = {}) {
  const router = Router();
  const perAddress = createRateLimiter({ name: "mcp", windowMs: 60_000, max: requestsPerMinute });
  const perToken = createRateLimiter({ name: "mcp-tool-calls", windowMs: 60_000, max: callsPerMinute, key: (req) => req.mcpAuth?.token });
  router.use(originGuard, perAddress, express.json({ limit: "64kb" }), requireMcpBearer({ verifiers }));
  router.use((req, res, next) => (req.method === "POST" && isToolCall(req.body) ? perToken(req, res, next) : next()));
  router.all("/", nodeBridge(handler));
  return router;
}
