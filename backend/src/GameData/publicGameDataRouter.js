import { withGuildDatabase } from "../Data/database.js";
import { createBlizzardIconMediaResolver } from "./blizzardIconMedia.js";
import { iconKnownInDatabase, sendIcon } from "./iconRegistry.js";
import express from "express";
import { gameInteger } from "./publicGameDataModel.js";
import { choiceInput, publicRead, textInput } from "../PublicApi/publicApi.js";
import { CATALOG_RECORDS, CATALOG_SLOTS, CATALOG_SORTS, catalogCategory } from "./publicCatalog.js";
import { publicCatalogFacets, publicGameScopes, readPublicItem, searchPublicItems } from "./publicGameDataRepository.js";

const scope = {
  build: textInput(/^[A-Za-z0-9._-]{1,64}$/),
  locale: textInput(/^(?:[a-z]{2}_[A-Z]{2}|und)$/),
};

const boundedInteger = (min, max = 2147483647, fallback) => (value) => {
  if (value === undefined) return fallback;
  return /^\d{1,10}$/.test(value) ? gameInteger(value, min, max) ?? undefined : undefined;
};

export function createPublicGameDataRouter({ iconMediaResolver } = {}) {
  const icons = iconMediaResolver || createBlizzardIconMediaResolver();
  const router = express.Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    next();
  });
  router.get("/icons/:fileDataId", async (req, res) => {
    const id = /^\d+$/.test(req.params.fileDataId) ? gameInteger(req.params.fileDataId, 1) : null;
    if (!id) { res.status(400).json({ error: "invalid_icon_file_data_id" }); return; }
    // Icons of items the website knows (any source), never a proxy for anything.
    const known = withGuildDatabase((db) => iconKnownInDatabase(db, id));
    if (!known) { res.status(404).json({ error: "icon_not_observed" }); return; }
    try {
      await sendIcon(res, id, { resolver: icons });
    } catch {
      res.status(404).json({ error: "icon_media_not_found" });
    }
  });
  router.get("/scopes", publicRead("catalog_scopes", { read: publicGameScopes }));
  router.get("/items", publicRead("catalog", {
    query: {
      ...scope,
      after: boundedInteger(0, undefined, 0),
      limit: boundedInteger(1, 100, 40),
      quality: boundedInteger(0, 8, null),
      category: catalogCategory,
      slot: choiceInput(CATALOG_SLOTS.map(({ key }) => key), ""),
      minLevel: boundedInteger(0, 1000, null),
      maxLevel: boundedInteger(0, 1000, null),
      profession: boundedInteger(1, undefined, null),
      records: choiceInput(CATALOG_RECORDS, "all"),
      sort: choiceInput(CATALOG_SORTS, "id"),
      q: (value = "") => value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined,
    },
    read: ({ build, ...inputs }) => searchPublicItems({ ...inputs, gameBuild: build }),
  }));
  router.get("/facets", publicRead("catalog_facets", {
    query: scope,
    read: ({ build, locale }) => publicCatalogFacets({ gameBuild: build, locale }),
  }));
  router.get("/items/:itemId", publicRead("catalog", {
    params: { itemId: boundedInteger(1) },
    query: scope,
    missingError: "item_not_observed",
    read: ({ itemId, build, locale }) => readPublicItem(itemId, { gameBuild: build, locale }),
  }));
  return router;
}
