// Upgrade planner: the budget optimizer. A multiple-choice knapsack: gear
// is grouped by slot (rings, trinkets and the two hands are each one group,
// with pairs as single options), each group takes at most one option, and
// the total gold cost stays within the budget. Deterministic dynamic
// programming over bounded cost buckets; pure, no database.
//
// option = { key, cost (copper, ≥ 0), value (> 0), ... }. Each group also
// has an implicit "keep what I wear" option (cost 0, value 0).

export const DEFAULT_BUCKET_COPPER = 100; // one silver
export const MAX_BUCKETS = 4000;
export const MAX_FRONTIER_POINTS = 8;

const EPSILON = 1e-9;

const byCostThenValue = (a, b) => a.cost - b.cost || b.value - a.value || String(a.key).localeCompare(String(b.key));

// Options another option beats outright (no more expensive, at least as
// valuable, strictly better in one) can never be in an optimal set. Sorted
// by cost, the survivors have strictly increasing value.
export function pruneDominated(options) {
  const kept = [];
  let best = 0;
  for (const option of [...options].filter((entry) => entry.value > EPSILON).sort(byCostThenValue)) {
    if (option.value > best + EPSILON) {
      kept.push(option);
      best = option.value;
    }
  }
  return kept;
}

// At most `max` options, evenly spread over the cost range (the cheapest and
// the most valuable are always kept). Deterministic.
export function thinOptions(options, max) {
  if (options.length <= max) return options;
  const step = (options.length - 1) / (max - 1);
  const picked = new Set(Array.from({ length: max }, (_, index) => Math.round(index * step)));
  return options.filter((_, index) => picked.has(index));
}

// groups: [{ key, options: [...] }]. Returns the best set within the
// budget and the frontier of budget against value.
export function optimizeBudget(groups, budgetCopper, { bucketCopper = DEFAULT_BUCKET_COPPER, maxBuckets = MAX_BUCKETS, maxFrontier = MAX_FRONTIER_POINTS } = {}) {
  const budget = Math.max(0, Math.floor(Number(budgetCopper) || 0));
  const bucket = Math.max(1, bucketCopper, Math.ceil(budget / maxBuckets));
  const size = Math.floor(budget / bucket);
  // Costs round up, so a set that fits in buckets fits in copper.
  const prepared = groups.map((group) => ({
    key: group.key,
    options: group.options.filter((option) => option.value > EPSILON && option.cost <= budget)
      .map((option) => ({ option, units: Math.ceil(option.cost / bucket) })).filter((entry) => entry.units <= size),
  })).filter((group) => group.options.length);

  let best = new Float64Array(size + 1);
  const choices = [];
  for (const group of prepared) {
    const next = Float64Array.from(best);
    const choice = new Int32Array(size + 1).fill(-1);
    group.options.forEach(({ units, option }, index) => {
      for (let b = size; b >= units; b -= 1) {
        const candidate = best[b - units] + option.value;
        if (candidate > next[b] + EPSILON) {
          next[b] = candidate;
          choice[b] = index;
        }
      }
    });
    choices.push(choice);
    best = next;
  }

  const pickAt = (units) => {
    const picked = [];
    let b = units;
    for (let g = prepared.length - 1; g >= 0; g -= 1) {
      const index = choices[g][b];
      if (index >= 0) {
        const { option, units: used } = prepared[g].options[index];
        picked.push({ group: prepared[g].key, option });
        b -= used;
      }
    }
    picked.reverse();
    return { picks: picked, cost: picked.reduce((sum, entry) => sum + entry.option.cost, 0), value: picked.reduce((sum, entry) => sum + entry.option.value, 0) };
  };

  const chosen = pickAt(size);
  // The frontier: each budget where the best value rises, reduced to a
  // Pareto set on the real copper cost, then to at most maxFrontier points.
  const steps = [];
  for (let b = 0; b <= size; b += 1) if (best[b] > (b ? best[b - 1] : 0) + EPSILON) steps.push(pickAt(b));
  const pareto = [];
  for (const point of steps.sort((a, b) => a.cost - b.cost || b.value - a.value)) {
    if (!pareto.length || point.value > pareto.at(-1).value + EPSILON) pareto.push(point);
  }
  return { chosen, frontier: thinOptions(pareto, maxFrontier), bucketCopper: bucket, buckets: size };
}
