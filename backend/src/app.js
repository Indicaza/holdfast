import { createPublicWorldAtlasRouter } from "./GameData/publicWorldAtlas.js";
import { createPublicGameDataRouter } from "./GameData/publicGameDataRouter.js";
import cors from "cors";
import express, { Router } from "express";
import { offsiteBackupHealth } from "./Data/offsiteBackup.js";
import { createGuildDirectoryRouter } from "./Guild/Directory/guildDirectoryRouter.js";

import { createDiscordAuthRouter } from "./Auth/discordAuth.js";
import { createAuditRouter } from "./Audit/auditRouter.js";
import { refreshDiscordSessionIfNeeded } from "./Auth/discordSession.js";
import {
  requireAuthenticated,
  requirePermission,
  resolveMemberAccess,
} from "./Auth/permissions.js";
import { attachSession, continuedSession, setSession } from "./Auth/session.js";
import { rejectRevokedSession } from "./Auth/sessionRevocation.js";
import { createCharacterRouter } from "./Character/characterRouter.js";
import { createGuildweaverAdminRouter } from "./Character/guildweaverAdminRouter.js";
import { createIntelligenceRouter } from "./Character/intelligenceRouter.js";
import { createPublicAtlasRouter } from "./Atlas/publicAtlas.js";
import { createFarmingRouter } from "./Economy/farmingRouter.js";
import { createCombatLabRouter } from "./CombatLab/combatLabRouter.js";
import { createSimBridgeRouter, simBridgeBodyParsers } from "./CombatLab/simBridgeRouter.js";
import { guildFeaturesEnabled, guildFeaturesMode, requireGuildFeatures } from "./Features/guildFeatures.js";
import { createBlizzardGameDataProvider } from "./GameData/blizzardGameDataProvider.js";
import { createBlizzardIconMediaResolver } from "./GameData/blizzardIconMedia.js";
import { createPlayerRouter } from "./Player/playerRouter.js";
import { createMarketRouter } from "./Market/marketRouter.js";
import { createPublicMarketRouter } from "./Market/publicMarketRouter.js";
import {
  createDevelopmentAuthRouter,
  developmentAuthEnabled,
} from "./Development/developmentAuth.js";
import { createDevelopmentIconMediaResolver } from "./Development/developmentIconMedia.js";
import { createQuestCompletionRouter } from "./Quest/questCompletionRouter.js";
import { createQuestRouter } from "./Quest/questRouter.js";
import { createGuildweaverQuestRouter } from "./Quest/guildweaverQuestRouter.js";
import { createLootBridgeRouter } from "./Loot/lootRouter.js";
import { createAtlasMediaRouter, createAtlasStudioRouter } from "./Atlas/Editorial/editorialRouter.js";
import { readQuestsFromDatabase } from "./Quest/questRepository.js";
import { guildDatabaseFile, withGuildDatabase } from "./Data/database.js";
import { upsertGuildMember } from "./Guild/memberRepository.js";
import { createMemberRouter } from "./Guild/memberRouter.js";
import { createBilletRouter } from "./Guild/billetRouter.js";
import { createAuthorityRouter } from "./Guild/authorityRouter.js";
import {
  guildContextFromSlug,
  holdfastGuildContext,
} from "./Guild/guildContext.js";
import { HOLDFAST_GUILD_ID } from "./Guild/guildScope.js";
import {
  guildweaverDownloadUrl,
  guildweaverReleaseMetadata,
} from "./Guildweaver/releaseConfig.js";
import { createNotificationRouter } from "./Notification/notificationRouter.js";
import {
  corsOrigin,
  createRateLimiter,
  parseTrustProxy,
  requireTrustedMutationOrigin,
  securityHeaders,
} from "./Security/httpSecurity.js";
import { mountProductionFrontend } from "./Production/frontend.js";
import { createStorageRouter } from "./Production/storageRouter.js";
import { createBridgeAdmission } from "./Security/bridgeAdmission.js";
import { redirectLegacyPaths } from "./Production/legacyRedirects.js";
import { createAccessTokenRouter } from "./CombatLab/accessTokenRouter.js";
import { createMcpRouter } from "./Mcp/mcpRouter.js";

export function createApp({ discordAuthOptions, developmentAuthOptions, publicGameDataOptions, marketRefresher = null, marketProviderConfig = null, startupStatus = null, storageObservatory = null, bridgeAdmission = process.env.NODE_ENV !== "test", mcpOptions = {} } = {}) {
  const app = express();
  const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);
  if (TRUST_PROXY !== false) {
    app.set("trust proxy", TRUST_PROXY);
  }

  app.disable("x-powered-by");
  app.use(securityHeaders);
  // The MCP endpoint (docs/combat-lab/MCP.md) checks Origin and answers CORS
  // itself and authenticates with bearer tokens only, so it comes before the
  // site's CORS, body parsing and session middleware.
  app.use("/mcp", createMcpRouter(mcpOptions));
  app.use(
    cors({
      origin: corsOrigin,
      credentials: true,
    }),
  );
  // Keep bulk bridge traffic from consuming every in-flight body/DB slot.
  // Test harnesses exercise admission separately with injected limits.
  if (bridgeAdmission) {
    const archiveAdmission = createBridgeAdmission({ capacity: 3, burst: 8, perSecond: 3 });
    const archivePollAdmission = createBridgeAdmission({ capacity: 4, burst: 16, perSecond: 8 });
    const uploadAdmission = createBridgeAdmission({ capacity: 4, burst: 12, perSecond: 6 });
    const readAdmission = createBridgeAdmission({ capacity: 6, burst: 16, perSecond: 10 });
    const simAdmission = createBridgeAdmission({ capacity: 4, burst: 12, perSecond: 6 });
    app.use("/api/bridge", (req, res, next) => {
      const route = req.path.toLowerCase().replace(/\/+$/, "");
      if (route.startsWith("/sim/")) return simAdmission(req, res, next);
      if (route.startsWith("/archive/jobs/")) return archivePollAdmission(req, res, next);
      if (route.startsWith("/archive/")) return archiveAdmission(req, res, next);
      if (req.method === "POST" && ["/telemetry", "/characters/snapshot", "/quests/actions"].includes(route)) return uploadAdmission(req, res, next);
      return readAdmission(req, res, next);
    });
  }
  // Guildweaver uploads carry whole recipe books: one crafting profession is
  // several hundred KB of JSON. Only the device-authenticated ingest routes
  // accept large bodies; everything else keeps the small default.
  app.post(["/api/bridge/telemetry", "/api/bridge/characters/snapshot", "/api/bridge/quests/actions"], (req, res, next) => {
    if (req.get("X-Guildweaver-Release") === "forever-live") return next();
    return res.status(409).json({ error: "forever_live_bridge_required" });
  });
  // Simulation jobs (Combat Lab, contracts C4): every method needs the live
  // release, since the job carries Forever character data.
  app.use("/api/bridge/sim", (req, res, next) => {
    if (req.get("X-Guildweaver-Release") === "forever-live") return next();
    return res.status(409).json({ error: "forever_live_bridge_required" });
  });
  for (const [route, parser] of simBridgeBodyParsers()) app.post(route, parser);
  app.use(["/api/bridge/telemetry", "/api/bridge/characters/snapshot"], express.json({ limit: "4mb" }));
  // gw-archive/2 attestations: up to LIMITS.maxAttestationRecords (key, sha256) pairs.
  app.use("/api/bridge/archive/v2/attestations", express.json({ limit: "512kb" }));
  app.use(express.json({ limit: "256kb" }));
  app.get("/api/bridge/release", (req, res) => {
    res.set("Cache-Control", "no-store");
    const ready = withGuildDatabase((db) => db.prepare("SELECT 1 FROM schema_migrations WHERE version = 14 AND name = 'forever_live_cutover'").get());
    res.status(ready ? 200 : 503).json({ gameRelease: ready ? "forever-live" : null });
  });
  app.post(["/api/bridge/telemetry", "/api/bridge/characters/snapshot"], (req, res, next) => {
    const envelope = req.body?.envelope || req.body?.snapshot;
    if ([envelope, envelope?.payload].some((value) => /\b(beta|ptr)\b/i.test(value?.realm || ""))) {
      return res.status(400).json({ error: "beta_game_data_rejected" });
    }
    return next();
  });
  app.use(attachSession, rejectRevokedSession);
  app.use("/api/bridge", createCharacterRouter());
  app.use("/api/bridge", createGuildweaverQuestRouter());
  app.use("/api/bridge", createLootBridgeRouter());
  app.use("/api/bridge", createSimBridgeRouter());
  app.use("/api", requireTrustedMutationOrigin);

  async function readiness(req, res) {
    res.set("Cache-Control", "no-store");

    try {
      withGuildDatabase((db) => {
        const settings = db.prepare("SELECT focused_quest_id FROM quest_settings WHERE guild_id = ?").get(HOLDFAST_GUILD_ID);
        if (!settings) throw new Error("Quest settings are missing");
        if (settings.focused_quest_id && !db.prepare("SELECT id FROM quests WHERE guild_id = ? AND id = ?").get(HOLDFAST_GUILD_ID, settings.focused_quest_id)) throw new Error("Featured quest is missing");
        if (!Number(db.prepare("SELECT COUNT(*) AS count FROM rank_authority WHERE guild_id = ?").get(HOLDFAST_GUILD_ID).count)) throw new Error("Rank authority is missing");
        db.prepare("SELECT COUNT(*) FROM members").get();
        db.prepare("SELECT COUNT(*) FROM contribution_transactions").get();
        db.prepare("SELECT COUNT(*) FROM notifications").get();
      });
      const startup = startupStatus?.();
      res.json({
        status: "ok",
        offsiteBackup: await offsiteBackupHealth(),
        ...(startup ? { startup: { state: startup.state, startedAt: startup.startedAt, readyAfterMs: startup.readyAfterMs, phases: startup.phases } } : {}),
        // Only a status and alert codes are public; sizes stay in /api/admin/storage/health.
        ...(storageObservatory ? { storage: await storageObservatory.health().then(({ status, alerts }) => ({ status, alerts })).catch(() => ({ status: "unknown", alerts: [] })) } : {}),
      });
    } catch (error) {
      console.error("Readiness check failed", error);
      res.status(503).json({ status: "unavailable" });
    }
  }

  app.get("/api/health", readiness);
  app.get("/api/health/live", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ status: "ok", release: process.env.RENDER_GIT_COMMIT || process.env.HOLDFAST_RELEASE_SHA || null });
  });
  app.get("/api/health/ready", readiness);

  app.get(
    "/api/health/data",
    requirePermission("site.admin"),
    (req, res) => {
      res.set("Cache-Control", "no-store");

      try {
        const data = withGuildDatabase((db) => {
          const count = (table) =>
            Number(
              db
                .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
                .get()?.count || 0,
            );

          let questDocument = { readable: true, error: null };

          try {
            readQuestsFromDatabase(db, HOLDFAST_GUILD_ID);
          } catch (error) {
            questDocument = {
              readable: false,
              error: error?.message || "Unknown quest data error.",
            };
          }

          return {
            databaseFile: guildDatabaseFile(),
            members: count("members"),
            quests: count("quests"),
            objectives: count("objectives"),
            assignments: count("assignments"),
            contributions: count("contribution_transactions"),
            notifications: count("notifications"),
            auditEvents: count("audit_events"),
            migrations: db
              .prepare(
                "SELECT version, name, applied_at FROM schema_migrations ORDER BY version",
              )
              .all(),
            questDocument,
          };
        });

        res.json({ status: "ok", data });
      } catch (error) {
        console.error("Data health check failed", error);
        res.status(503).json({
          status: "unavailable",
          error: error?.message || "data_health_failed",
        });
      }
    },
  );

  const developmentEnv = developmentAuthOptions?.env || process.env;
  if (developmentAuthEnabled(developmentEnv)) {
    app.use(
      "/api/dev",
      createDevelopmentAuthRouter({
        ...developmentAuthOptions,
        env: developmentEnv,
      }),
    );
  }

  app.use(
    "/api/auth",
    createRateLimiter({
      name: "auth",
      windowMs: 10 * 60 * 1000,
      max: 60,
    }),
    createDiscordAuthRouter(discordAuthOptions),
  );
  // One dungeon shows more icons than a minute's worth of data requests, so
  // icons (redirects to known images) have their own limit.
  const publicDataLimit = createRateLimiter({ name: "public-game-data", windowMs: 60000, max: 120 });
  const publicIconLimit = createRateLimiter({ name: "public-game-icons", windowMs: 60000, max: 600 });
  app.use("/api/game-data/v1", (req, res, next) => (req.path.startsWith("/icons/") ? publicIconLimit : publicDataLimit)(req, res, next));
  app.use("/api/game-data/v1/dungeons", createPublicAtlasRouter());
  app.use("/api/game-data/v1/world-atlas", createPublicWorldAtlasRouter());
  app.use("/api/game-data/v1/auction-house", createPublicMarketRouter());
  app.use("/api/game-data/v1", createPublicGameDataRouter({ ...(developmentAuthEnabled(developmentEnv) ? { iconMediaResolver: createDevelopmentIconMediaResolver() } : {}), ...publicGameDataOptions }));
  app.use("/api/notifications", createNotificationRouter());
  // Personal access tokens for AI assistants (the /mcp endpoint).
  app.use("/api/account/access-tokens", createAccessTokenRouter());
  // What the site offers right now. Public, for the production monitor and
  // tooling; the browser reads the same switch from index.html.
  app.get("/api/site", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ guildFeatures: guildFeaturesEnabled(), mode: guildFeaturesMode() });
  });
  // Guild discovery and registration, hidden while guild features are off.
  app.use("/api/guilds", requireGuildFeatures, createGuildDirectoryRouter());

  // Each guild's quests, roster, billets, authority and audit. The same
  // router instances serve /api/g/:slug/... for any guild and the original
  // unscoped paths, which stay Holdfast's for the current frontend. Every
  // repository call inside them is scoped to req.guild.
  const questCompletionRouter = createQuestCompletionRouter();
  const questRouter = createQuestRouter();
  const memberRouter = createMemberRouter();
  const billetRouter = createBilletRouter();
  const authorityRouter = createAuthorityRouter();
  const auditRouter = createAuditRouter();

  app.use("/api/quests", holdfastGuildContext, questCompletionRouter, questRouter);
  app.use("/api/guild/members", holdfastGuildContext, memberRouter);
  app.use("/api/guild/billets", holdfastGuildContext, billetRouter);
  app.use("/api/guild/authority", holdfastGuildContext, authorityRouter);
  app.use("/api/admin/audit", holdfastGuildContext, auditRouter);

  const guildApi = Router({ mergeParams: true });
  guildApi.get("/me", requireAuthenticated, (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      guild: req.guild,
      member: Boolean(req.auth.guildMember),
      role: req.auth.guildMember ? req.auth.guild?.role || null : null,
      rank: req.auth.guildMember ? req.auth.authority.memberRank : null,
      authority: req.auth.authority,
      permissions: req.auth.permissions,
    });
  });
  guildApi.use("/quests", questCompletionRouter, questRouter);
  guildApi.use("/members", memberRouter);
  guildApi.use("/billets", billetRouter);
  guildApi.use("/authority", authorityRouter);
  guildApi.use("/audit", auditRouter);
  app.use("/api/g/:slug", requireGuildFeatures, guildContextFromSlug, guildApi);

  app.use("/api/intelligence/farming", createFarmingRouter());
  // One game-data provider and icon resolver (and their caches) for the guild
  // workspace and the player dashboard.
  const gameDataProvider = createBlizzardGameDataProvider();
  const iconMediaResolver = developmentAuthEnabled(developmentEnv)
    ? createDevelopmentIconMediaResolver()
    : createBlizzardIconMediaResolver();
  app.use("/api/intelligence", createIntelligenceRouter({ gameDataProvider, iconMediaResolver }));
  app.use("/api/player", createPlayerRouter({ provider: gameDataProvider, icons: iconMediaResolver }));
  app.use("/api/combat-lab", createCombatLabRouter());
  app.use("/api/market", createRateLimiter({ name: "market", windowMs: 60000, max: 300 }), createMarketRouter({ refresher: marketRefresher, providerConfig: marketProviderConfig }));
  app.use("/api/admin/guildweaver", createGuildweaverAdminRouter());
  // The Dungeon Content Studio (site.admin only): editorial overrides of the atlas.
  app.use("/api/admin/atlas-studio", createAtlasStudioRouter());
  app.use("/api/atlas-media", createAtlasMediaRouter());

  app.get("/api/guildweaver/release", (req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json(guildweaverReleaseMetadata(process.env));
  });

  app.get("/api/me", refreshDiscordSessionIfNeeded, async (req, res) => {
    res.set("Cache-Control", "no-store");

    if (!req.auth) {
      res.json({ authenticated: false });
      return;
    }

    // Sessions from before open sign-in were all in Holdfast's server.
    const homeServer = req.auth.homeServer !== false;

    try {
      await upsertGuildMember(req.auth.user, req.auth.permissions, { homeServer });
    } catch (error) {
      console.error("Unable to update guild member directory", error);
    }

    const { authority, guild, holdfastMember } = resolveMemberAccess(req.auth.user.id);
    req.auth.permissions = authority.permissions;
    req.auth.authority = authority;

    setSession(res, {
      ...continuedSession(req.auth),
      user: req.auth.user,
      permissions: authority.permissions,
      homeServer,
      verifiedAt: req.auth.verifiedAt,
    });

    res.json({
      authenticated: true,
      user: req.auth.user,
      permissions: authority.permissions,
      authority,
      guild,
      holdfastMember,
    });
  });

  if (storageObservatory) {
    app.use("/api/admin/storage", createStorageRouter({ observatory: storageObservatory }));
  }

  app.get("/api/admin/ping", requirePermission("site.admin"), (req, res) => {
    res.json({
      status: "ok",
      user: req.auth.user,
    });
  });

  app.use("/api", (req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  app.get("/guildweaver/download/:platform/sha256", (req, res) => {
    const target = guildweaverDownloadUrl(req.params.platform, {
      env: process.env,
      checksum: true,
    });

    if (!target) {
      res.status(404).json({ error: "unsupported_platform" });
      return;
    }

    res.redirect(302, target);
  });

  app.get("/guildweaver/download/:platform", (req, res) => {
    const target = guildweaverDownloadUrl(req.params.platform, {
      env: process.env,
    });

    if (!target) {
      res.status(404).json({ error: "unsupported_platform" });
      return;
    }

    res.redirect(302, target);
  });

  // Old single-guild paths, before the SPA fallback answers them as pages.
  app.use(redirectLegacyPaths);
  mountProductionFrontend(app);

  app.use((error, req, res, next) => {
    if (error?.code === "cors_origin_rejected") {
      res.status(403).json({ error: "origin_not_allowed" });
      return;
    }

    if (error?.type === "entity.parse.failed") {
      res.status(400).json({ error: "invalid_json" });
      return;
    }

    if (error?.type === "entity.too.large") {
      res.status(413).json({ error: "payload_too_large" });
      return;
    }

    console.error("Unhandled request error", error);

    if (res.headersSent) {
      next(error);
      return;
    }

    res.status(500).json({ error: "internal_server_error" });
  });

  return app;
}
