const COMPLETE_STATUSES = new Set(["complete", "authoritative"]);
const INCOMPLETE_STATUSES = new Set(["partial", "unavailable", "unknown"]);
// Numeric capture times below this are Unix seconds; the rest are milliseconds.
const FIRST_MILLISECOND_TIMESTAMP = 100_000_000_000;

function objectOrEmpty(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function sectionStatus(snapshot, key) {
  const raw = objectOrEmpty(snapshot?.capture?.sections)[key];
  if (typeof raw === "string") return raw.toLowerCase();
  if (raw && typeof raw === "object") return String(raw.status || "").toLowerCase();
  return "";
}

function hasContent(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return value !== null && value !== undefined && value !== "";
}

function shouldUseIncomingSection(previous, incoming, key) {
  const status = sectionStatus(incoming, key);
  if (COMPLETE_STATUSES.has(status)) return true;
  if (INCOMPLETE_STATUSES.has(status)) {
    return !hasContent(previous?.[key]);
  }

  if (hasContent(incoming?.[key])) return true;
  return !hasContent(previous?.[key]);
}

function mergeSection(merged, previous, incoming, key, preservedSections) {
  if (shouldUseIncomingSection(previous, incoming, key)) {
    if (Object.hasOwn(incoming || {}, key)) {
      merged[key] = incoming[key];
    }
    return;
  }

  if (Object.hasOwn(previous || {}, key)) {
    merged[key] = previous[key];
    preservedSections.push(key);
  }
}

function professionIdentity(profession) {
  const id = profession?.skillLineId ?? profession?.professionID ?? profession?.professionId ?? profession?.id;
  if (id !== null && id !== undefined && String(id) !== "") return `id:${id}`;
  const name = String(profession?.name || profession?.skillLineName || "").trim().toLowerCase();
  return name ? `name:${name}` : "";
}

export function preserveProfessionRecipes(previousProfessions, incomingProfessions) {
  const previousByIdentity = new Map();
  for (const profession of arrayOrEmpty(previousProfessions)) {
    const key = professionIdentity(profession);
    if (key) previousByIdentity.set(key, profession);
  }

  return arrayOrEmpty(incomingProfessions).map((profession) => {
    const previous = previousByIdentity.get(professionIdentity(profession));
    if (!previous) return profession;
    const incomingRecipes = arrayOrEmpty(profession?.recipes);
    const previousRecipes = arrayOrEmpty(previous?.recipes);
    if (incomingRecipes.length || !previousRecipes.length) return profession;

    return {
      ...profession,
      recipes: previous.recipes,
      recipeSnapshotAt: profession?.recipeSnapshotAt ?? previous.recipeSnapshotAt,
      recipeSource: profession?.recipeSource ?? previous.recipeSource,
    };
  });
}

export function snapshotCapturedAt(snapshot) {
  const numeric = Number(snapshot?.capturedAt);
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(numeric < FIRST_MILLISECOND_TIMESTAMP ? numeric * 1000 : numeric).toISOString();
  }
  const parsed = new Date(snapshot?.capturedAt);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

export function isOlderSnapshot(incomingCapturedAt, currentCapturedAt) {
  if (!currentCapturedAt) return false;
  const incoming = new Date(incomingCapturedAt).getTime();
  const current = new Date(currentCapturedAt).getTime();
  if (!Number.isFinite(incoming) || !Number.isFinite(current)) return false;
  return incoming < current;
}

export function mergeCharacterSnapshot(previousSnapshot, incomingSnapshot) {
  const previous = objectOrEmpty(previousSnapshot);
  const incoming = objectOrEmpty(incomingSnapshot);
  const merged = { ...previous, ...incoming };
  const preservedSections = [];

  for (const key of ["stats", "attributes", "equipment", "talents", "professions", "recipes"]) {
    mergeSection(merged, previous, incoming, key, preservedSections);
  }

  const recipesAuthoritative = COMPLETE_STATUSES.has(sectionStatus(incoming, "recipes"));
  if (!recipesAuthoritative && Array.isArray(merged.professions)) {
    const professionsWithRecipes = preserveProfessionRecipes(previous.professions, merged.professions);
    if (JSON.stringify(professionsWithRecipes) !== JSON.stringify(merged.professions)) {
      merged.professions = professionsWithRecipes;
      preservedSections.push("recipes");
    }
  }

  for (const key of ["guild", "specialization"]) {
    const status = sectionStatus(incoming, key);
    const explicitlyComplete = COMPLETE_STATUSES.has(status);
    const explicitlyUnavailable = INCOMPLETE_STATUSES.has(status);
    if (!explicitlyComplete && (explicitlyUnavailable || !hasContent(incoming[key])) && hasContent(previous[key])) {
      merged[key] = previous[key];
      preservedSections.push(key);
    }
  }

  merged.capture = {
    ...objectOrEmpty(previous.capture),
    ...objectOrEmpty(incoming.capture),
    projection: {
      preservedSections: [...new Set(preservedSections)],
    },
  };

  return {
    snapshot: merged,
    preservedSections: merged.capture.projection.preservedSections,
  };
}
