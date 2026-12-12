// get_mechanics_coverage: what Combat Lab can and cannot answer today, from
// ADR-001 (docs/combat-lab/ADR-001-combat-lab.md). Static and honest: a
// capability is "available" only once its code has shipped here.

import { SCOPES, requireScope } from "./context.js";

export const COVERAGE_VERSION = "2026-12-11";

const AREAS = Object.freeze([
  { area: "character_data", status: "available", tools: ["list_characters", "get_character", "get_equipment", "get_talent_tree"],
    detail: "Gear, stats and talents as the player's game client last synced them through the Guildweaver Bridge." },
  { area: "items_and_prices", status: "available", tools: ["search_items", "search_auctions", "get_price_history"],
    detail: "Item facts from game data; Auction House asking prices per auction house, with freshness and confidence. Not sales, not availability." },
  { area: "loot_and_quest_rewards", status: "available", tools: ["get_dungeon_loot", "search_quest_rewards"],
    detail: "Observed dungeon loot (loot windows, rolls, journal) and classic reference loot and quest rewards, labelled by provenance." },
  { area: "wishlist", status: "available", tools: ["get_wishlist", "update_wishlist"],
    detail: "Per-character gear wishlist; writes need the wishlist:write scope." },
  { area: "combat_capture", status: "available", tools: ["list_encounters", "get_encounter"],
    detail: "Encounters come from the game's own combat log files, read on the player's computer by the Bridge (addons cannot read the combat log on Forever). "
      + "Combat logging is off by default in the game: the player has to turn it on, and only a Bridge with combat log reading syncs encounters. "
      + "Only summaries are stored; other players are never identified." },
  { area: "combat_analysis", status: "available", tools: ["analyze_combat"],
    detail: "Observed rates per encounter kind (median and 90th percentile), deaths, trends and what killed the character, with sample sizes and a "
      + "confidence from them. Roles and trends are inferred from the observations and labelled so." },
  { area: "simulation_level_60", status: "available", tools: ["run_simulation", "compare_builds", "get_simulation_status", "cancel_simulation"],
    detail: "Warrior at level 60 (Arms, Fury and Protection) with wowsims/forever v1.0.38 (pinned release), run on the player's own computer by the "
      + "Guildweaver Bridge after `gw sim install`, never on the server. Needs the sim:run scope. A job no Bridge picks up within 10 minutes expires "
      + "(bridge_offline). Simulation by wowsims." },
  { area: "simulation_other_classes", status: "not_yet_available", tools: [],
    detail: "wowsims/forever models other classes, but only Warrior is wired through Guildweaver so far." },
  { area: "simulation_leveling", status: "unsupported", tools: [],
    detail: "The simulation engine models level 60 only. Leveling characters will get deterministic stat-based estimates, labelled as estimates, not simulations." },
  { area: "upgrade_planning", status: "available", tools: ["find_upgrades", "optimize_shopping_list"],
    detail: "Attainable upgrades (auction house, dungeon drops, dungeon quest rewards) scored by a versioned stat-weight model, with useful lifetime "
      + "and a budget shopping list. Estimates, not simulations; Warrior weights are the most detailed, other classes use generic weights." },
]);

export function getMechanicsCoverage(ctx) {
  requireScope(ctx, SCOPES.read);
  return {
    version: COVERAGE_VERSION,
    game: { product: "World of Warcraft Forever", client: "1.60.1", levelCap: 60 },
    areas: AREAS.map((entry) => ({ ...entry, tools: [...entry.tools] })),
    principles: [
      "Every value carries provenance: observed, inferred, simulated, estimated or reference.",
      "No language model takes part in any calculation; numbers come from deterministic code.",
      "Other players are never identified: only the player's own characters are named.",
    ],
    provenance: "reference",
  };
}
