// The pattern for public, read-only game data (mounted under
// /api/game-data/v1, which rate-limits by IP):
//
// - A resource declares every input it takes. Anything else, an input given
//   twice, or one that does not parse, answers 400.
// - `read` gets only those parsed inputs, never the request. A public answer
//   cannot depend on who is asking, so it is safe to cache publicly.
// - `read` builds its answer from public sources and names each field it
//   returns (`pick`): a field added to a private response later stays private.
// - Nothing found (null) is 404. Failures are logged, never described, and
//   never cached.

export const PUBLIC_CACHE = "public, max-age=60, stale-while-revalidate=120";

// The named fields of an object, when it has them.
export function pick(value, fields) {
  return Object.fromEntries(fields.filter((field) => value?.[field] !== undefined).map((field) => [field, value[field]]));
}

// Inputs: (text | undefined) => parsed value, or undefined when invalid.
export const textInput = (pattern) => (text) => (text !== undefined && pattern.test(text) ? text : undefined);
export const choiceInput = (choices, fallback) => (text) => (text === undefined ? fallback : choices.includes(text) ? text : undefined);

function parseInputs(values, inputs) {
  if (Object.keys(values).some((key) => !Object.hasOwn(inputs, key))) return null;
  const parsed = {};
  for (const [key, parse] of Object.entries(inputs)) {
    const value = values[key];
    if (value !== undefined && typeof value !== "string") return null;
    parsed[key] = parse(value);
    if (parsed[key] === undefined) return null;
  }
  return parsed;
}

export function publicRead(name, { params = {}, query = {}, read, missingError = `${name}_not_found` }) {
  return (req, res) => {
    res.set("Cache-Control", "no-store");
    const path = parseInputs({ ...req.params }, params);
    const search = parseInputs({ ...req.query }, query);
    if (!path || !search) {
      res.status(400).json({ error: `invalid_${name}_query` });
      return;
    }
    try {
      const result = read({ ...path, ...search });
      if (result === null) {
        res.status(404).json({ error: missingError });
        return;
      }
      res.set("Cache-Control", PUBLIC_CACHE);
      res.json(result);
    } catch (error) {
      console.error(`Unable to read public ${name}`, error);
      res.status(500).json({ error: `${name}_unavailable` });
    }
  };
}
