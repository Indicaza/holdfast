# Upgrade planner

The upgrade planner recommends gear a character can actually get: items it can use now or within a few levels, from the auction house, dungeon drops and dungeon quest rewards. It is not a best-in-slot list. It also builds a shopping list for a gold budget. It is PR 7 of [ADR-001](ADR-001-combat-lab.md). The tools are `find_upgrades` and `optimize_shopping_list` ([MCP.md](MCP.md), contracts C5).

Every number is deterministic code (D11) and carries provenance (D10). Gains are **estimates** from a versioned weight model. They are not simulations and never DPS numbers.

## Where the code is

| File | What |
|---|---|
| `backend/src/CombatLab/upgrades/itemModel.js` | Item shape, stat ids, class masks, the per-class proficiency table, slots |
| `backend/src/CombatLab/upgrades/weights.js` | `WEIGHTS_VERSION`, objectives, weights and the non-linear tank models |
| `backend/src/CombatLab/upgrades/sources.js` | Item pool and sources: auction, typical price, dungeon drops, quest rewards |
| `backend/src/CombatLab/upgrades/planner.js` | Candidates, gains, useful lifetime, optimizer groups |
| `backend/src/CombatLab/upgrades/optimizer.js` | Multiple-choice knapsack, frontier |
| `backend/src/CombatLab/services/upgradeService.js` | `findUpgrades`, `optimizeShoppingList`, `addUpgradesToWishlist` (ownership, scopes, input checks) |
| `backend/src/Mcp/upgradeTools.js` | The two MCP tools and their schemas |

## Pipeline

1. **Character.** The class, level, spec, race and realm come from the character read model. The faction comes from the add-on's quest state when there is one, otherwise from the race. Worn gear is read per slot id.
   - A worn item that is in the item data is valued from the item data, so it is compared on the same basis as the candidates.
   - Otherwise its stats are read from the game's own report: `ITEM_MOD_*` stats, armor, and "Equip:" tooltip lines. Percentages are converted to ratings (below).
   - Its on-use effects, procs, set bonuses and enchant are noted as caveats ("replaces_unvalued_effect", "replaces_enchanted_item"). They are not valued.
2. **Candidates**, cheapest filters first:
   - an equippable slot;
   - the class mask (`allowableClass`);
   - armor and weapon proficiency from the class table (provenance `reference`: classic trainer rules). Warriors and Paladins wear plate from 40, Hunters and Shamans mail from 40. Dual wielding starts at 20 for Warriors and Hunters and at 10 for Rogues;
   - the level window: required level from `level − 10` to `level + horizonLevels` (horizon 0–10, default 5, never past 60).

   Random-suffix items are skipped, because their stats depend on the suffix. Items whose stats are unknown are skipped too. Both are counted in `notes`.
3. **Sources.** Each source has a kind, provenance, freshness and confidence:

   | kind | provenance | price | notes |
   |---|---|---|---|
   | `auction` | observed | `costToBuy(levels, 1)`, the cheapest listed unit | On the character's auction house (region + realm + faction), or `marketKey`. Labelled "seen N h ago" and never "available": caveat `listing_may_be_gone`. Older than `STALE_SECONDS` (24 h): `stale_price`, confidence low. |
   | `auction_typical` | observed | 14-day median asking price | Only when nothing fresh is listed and at least 3 days back the median. Caveat `typical_price_not_listed_now`. |
   | `dungeon` | reference | none (time, not gold) | A boss, rare or trash drop in 5- to 20-player dungeons, with the dungeon's level range. Flags `dungeon_above_level` and `dungeon_below_level`. Raid loot is not counted as attainable. |
   | `quest` | reference | none | Dungeon quest rewards. Faction, class and race limits, minimum level within the horizon, and quests already completed (when the add-on reported them) are applied. `quest_choice_reward` marks one-of-several rewards. Raid quests are left out. |

   **Crafted items** have no source of their own, because crafting costs are not computed. A crafted item listed on the auction house is priced there.

   The first source shown is a fresh listing, then a quest, a drop, a typical price, a stale listing. Other kinds appear in `alsoFrom`. `maxPrice` drops gold sources above it.
4. **Gain**: the model's value of (candidate − what it replaces) in its slot:
   - Rings and trinkets replace the weaker of the two worn ones. An item already worn is never offered again.
   - A two-hander replaces both hands (caveat `two_hand_replaces_off_hand`).
   - An off-hand item, when a two-hander is worn, only counts in main hand + off hand pairs.
5. **Useful lifetime**: from the level the item becomes usable until a candidate in the same placement becomes usable that is strictly better and costs no more gold. Dungeon and quest items cost 0 here. The count is capped at the horizon.
   - `lifetimeFactor = lifetimeLevels / (horizon levels counted from now)`.
   - `value = gain × lifetimeFactor`. Both `gain` and `value` are returned.
   - At level 60 there are no levels to count: `lifetimeLevels` is null and the factor is 1.
6. **Shopping list**: a multiple-choice knapsack, described below.

## Weight model (`WEIGHTS_VERSION = upgrade-weights/2026-12-11.1`)

**Units.** For `dps`, `threat`, `leveling` and custom weights the unit is a "score" point, about one attack power. For Warriors, 1 Strength = 2 attack power, and 14 attack power = 1 weapon damage per second. `gainPct` is the gain as a percentage of the score of the gear worn now.

**Warrior weights** (score per stat point; ratings are rating points):

| objective | str | agi | ap | crit | hit | sta | armor | other | MH dps | MH avg hit | OH dps |
|---|---|---|---|---|---|---|---|---|---|---|---|
| dps, Arms | 2 | 1.1 | 1 | 1.6 | 1.8 | 0.1 | 0.005 | ranged dps 0.5 | 14 | 14/6 | 7 |
| dps, Fury | 2 | 1.1 | 1 | 1.6 | 1.8 | 0.1 | 0.005 | ranged dps 0.5, OH avg hit 0.7 | 14 | 14/10 | 7 |
| threat | 2 | 0.6 | 1 | 1.2 | 2 | 0.2 | 0.01 | defense 0.2 | 10 | 1 | 3 |
| leveling | 2 | 1.1 | 1 | 1.4 | 1.4 | 0.6 | 0.03 | spi 0.1, OH avg hit 0.5 | 14 | 14/8 | 7 |

- **Weapons dominate at low levels.** Weapon damage per second is worth 14 score (one point of white damage per second), whatever the level, while stats on low-level items are small.
- **Average weapon hit** counts because instant attacks deal weapon damage once per use: about every 6 s for Arms (Mortal Strike, Overpower, Slam), every 10 s for Fury (Whirlwind) and every 8 s while leveling. That is why slow two-handers score higher for Arms.
- **Arms or Fury.** The spec text decides. Without one, a worn two-hander means Arms.

**Tank models.** They are non-linear and evaluated against the character sheet's totals: health, armor, dodge, parry, block, block value. Level-based defaults fill in missing totals, with caveat `character_totals_estimated`.
- `tank_ehp`: effective health = health / (1 − armor reduction), with 10 health per Stamina and 2 armor per Agility. Armor reduction is armor / (armor + 400 + 85 × level) below 60, and armor / (armor + 467.5 × level − 22167.5) at 60, capped at 75%.
- `damage_taken`: the change in the share of melee damage still taken, in per mille. It combines avoidance (5% base miss; defense gives 0.04% miss, dodge, parry and block per point; 20 Agility = 1% dodge), armor, and blocks (block chance × min(0.75, block value / (10 × level + 20)); block value includes Strength / 20). Confidence is low: caveat `avoidance_conversions_assumed`.
- `balanced`: half the per-mille dps gain plus half the per-mille effective-health gain.

**Defaults.** Below 60 the default is `leveling` (Protection: `balanced`). At 60 it is `dps` (Protection: `tank_ehp`).

**Other classes** get one generic damage profile each (caveat `generic_class_weights`, confidence low). Examples: Rogue agi 2 / weapon 14, Hunter agi 2 / ranged weapon 14, casters int and spell power, Priest healing and mp5. `threat` falls back to that profile. `tank_ehp` and `damage_taken` apply to every class, flagged `tank_model_generic_class`.

**Custom weights.** `weights` overrides the objective: any of the vector keys, each 0–100. The result has objective `custom` and confidence low.

**Stat ids** (Forever item data, ForeverDB-merged when enabled):

| ids | stat |
|---|---|
| 3 / 4 / 5 / 6 / 7 | agi / str / int / spi / sta |
| 12 | defense |
| 13 / 14 / 15 | dodge / parry / block rating |
| 31 | hit rating |
| 32 | crit rating |
| 38 | attack power |
| 41 / 42 / 45 | healing / spell damage / spell power |
| 43 | mp5 |
| 48 | block value |
| 51–56 | resistances (valued 0) |
| 84–88 | school spell damage |

Any other id is kept as `unvalued_stats`.

**Rating calibration.** Forever uses ratings. About 10 hit rating = 1% hit and 14 crit rating = 1% crit at 60. Both were calibrated on items whose classic tooltips state percentages (Blackstone Ring, Battleborn Armbraces, Savage Gladiator Chain and others). 15 parry rating = 1% was calibrated on Dreadforge Retaliator. **Assumed:** 12 dodge rating = 1% and 5 block rating = 1%. Rating scaling below 60 is not modelled.

## Optimizer

- **Groups.** One group per slot. Rings, trinkets and "weapon" (main hand, off hand, two-hander) are groups whose options include **pairs**, built from the best 8 candidates per side. A pair is never the same item twice: unique-equipped is not in the item data. Each group also has an implicit "keep what I wear" option.
- **Value of a pair** = the model's gain of the combined change × the lower lifetime factor of the two.
- **Pruning.** Dominated options are removed first: an option is dropped when another costs no more and is worth more. Each group is then thinned to at most 40 options, spread over the cost range.
- **Dynamic program.** Costs round **up** to buckets: one silver, or budget / 4000 when that is larger, so at most 4,000 buckets. A set that fits in buckets therefore fits the budget in copper. Ties are broken by option order, which is sorted, so results are deterministic.
- **Output:**
  - the best set (`picks`, `items`, `spentCopper`, `totalValue`);
  - a **frontier** of up to 8 Pareto points (real copper cost against value, both strictly rising), always ending at the best set;
  - `bestPerGold`: value per gold of single priced items.
- **Dungeon drops and quests** are left out by default. `includeDungeonDrops` and `includeQuests` add them at 0 gold, with a note that the plan then assumes you get them.
- **Additivity.** Values are added across slots. That is exact for the linear models and an approximation for the tank models and for caps (hit cap, armor and avoidance diminishing). This caveat is in every result.

Tests (`backend/test/upgradePlanner.test.js`):
- the dynamic program equals brute force on 300 seeded random cases;
- the frontier rises monotonically;
- a 4,000-item pool is planned in under 300 ms. It measures about 80–110 ms on a laptop, and 10–25 ms per character for the service on real data once the item data is loaded (about 150 ms on the first call).

## Services, REST and MCP

| Service | REST (session) | MCP | Scope |
|---|---|---|---|
| `findUpgrades(ctx, {characterId, objective?, weights?, horizonLevels?, sources?, maxPrice?, slots?, marketKey?, limit?, cursor?})` | `GET /api/combat-lab/characters/:id/upgrades?objective=&horizonLevels=&sources=auction,dungeon&slots=head,finger&maxPrice=&marketKey=&limit=&cursor=` | `find_upgrades` | read |
| `optimizeShoppingList(ctx, {characterId, budgetCopper, objective?, weights?, horizonLevels?, includeDungeonDrops?, includeQuests?, maxPrice?, marketKey?})` | `POST /api/combat-lab/characters/:id/shopping-list` (JSON body; computes only, writes nothing) | `optimize_shopping_list` | read |
| `addUpgradesToWishlist(ctx, {characterId, itemIds (≤ 20), priority?, note?})` | `POST /api/combat-lab/characters/:id/shopping-list/wishlist` | use `update_wishlist` per item | wishlist:write |

- **Ownership.** Every call checks it (`requireOwnedCharacter`). Another player's character is `not_found`.
- **Wishlist.** Adding chosen items is always a separate, explicit call. It goes through the wishlist service (entries are marked `origin: "ai_import"`).
- **Each item** has:
  - `itemId`, `itemKey`, `slot`, `hand`, `usableAt`, `replaces` (worn item ids);
  - `source {kind, priceCopper, seenAgo, ageSeconds, confidence, provenance, levelRange, data.where}` and `alsoFrom`;
  - `gain`, `gainPct`, `lifetimeLevels`, `lifetimeFactor`, `value`;
  - `caveats` (codes) and `data.name`.
- **Game text** (item, dungeon, boss and quest names) is only under `data`.

## Limitations

- Estimates, not simulations. For level-60 Warriors, simulation validation (wowsims, through the Bridge) arrives with simulation jobs (ADR PR 6). Leveling characters stay on estimates (D5).
- Procs, on-use effects, set bonuses, enchants and random-suffix items are not valued. They are flagged instead.
- Talents are not read. Dual-wield, two-hand and shield specializations, and stance, are not modelled beyond the Arms/Fury split.
- Hit and expertise caps, rating scaling below 60, and attacker level differences are not modelled.
- Dungeon and quest sources are classic reference data, not observed loot. Items that the Forever client hides are flagged `not_in_forever_client_data` unless they were seen on the auction house.
- Auction prices are asking prices on one house. Random-suffix versions are not priced here.

## How to extend

- **Change a weight or rule:** edit `weights.js`, bump `WEIGHTS_VERSION`, update the golden test and this document.
- **A detailed model for another class:** add its table next to `WARRIOR` in `weights.js` and branch in `buildModel`. Give it confidence "medium" only once it is checked against simulation or observed data.
- **A new source** (for example observed loot or vendors): return `{kind, priceCopper, ageSeconds, seenAgo, confidence, provenance, where, levelRange, caveats}` from `sources.js`. Then add the kind to `SOURCE_RANK` in `planner.js` and to the tool schema.
- **Crafting:** once the market can price reagents (`Market/marketCrafting.js`), add a `crafted` source with the reagent cost as `priceCopper`.
