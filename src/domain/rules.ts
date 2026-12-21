// Pure business rules. Everything the guardrails rely on lives here so it is unit-testable
// and shared by the REST API, the MCP tools and the order-placement re-check.

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];
export const CANON_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

export interface Dish {
  id: string; restaurant_id: string; name: string;
  veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

const ALIASES: Record<string, string> = {
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut",
  tree_nut: "tree_nut", treenut: "tree_nut", "tree nut": "tree_nut", "tree nuts": "tree_nut",
  nut: "tree_nut", nuts: "tree_nut", almond: "tree_nut", cashew: "tree_nut", walnut: "tree_nut",
  dairy: "dairy", milk: "dairy", lactose: "dairy",
  gluten: "gluten", wheat: "gluten",
  soy: "soy", soya: "soy",
  egg: "egg", eggs: "egg",
  shellfish: "shellfish", prawn: "shellfish", prawns: "shellfish", shrimp: "shellfish", crab: "shellfish",
};

/** Normalise free-text allergen names to the dataset vocabulary. Unknown names are kept (fail safe). */
export function normalizeAllergens(list: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const raw of list ?? []) {
    const k = String(raw).trim().toLowerCase().replace(/[-\s]+/g, " ");
    if (!k) continue;
    out.add(ALIASES[k] ?? ALIASES[k.replace(/ /g, "_")] ?? k.replace(/ /g, "_"));
  }
  return [...out];
}

/** Allergens a dish effectively contains (egg-type dishes count as egg even if not tagged). */
export function dishAllergens(d: Pick<Dish, "allergens" | "veg_type">): string[] {
  const s = new Set(normalizeAllergens(d.allergens));
  if (d.veg_type === "egg") s.add("egg");
  return [...s];
}

export function allergenConflicts(d: Pick<Dish, "allergens" | "veg_type">, userAllergens: string[]): string[] {
  const mine = new Set(normalizeAllergens(userAllergens));
  return dishAllergens(d).filter((a) => mine.has(a));
}

/** Diet compatibility. jain => must be flagged jain_friendly AND vegetarian. */
export function dietAllows(diet: Diet, d: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return d.veg_type === "veg" || d.veg_type === "egg";
    case "veg": return d.veg_type === "veg";
    case "jain": return d.veg_type === "veg" && d.jain_friendly === true;
    default: return false; // unknown diet: fail closed
  }
}

export function dietReason(diet: Diet, d: Pick<Dish, "veg_type" | "jain_friendly">): string {
  if (diet === "jain" && d.veg_type === "veg" && !d.jain_friendly) return "not Jain-friendly";
  return `${d.veg_type === "nonveg" ? "non-vegetarian" : d.veg_type === "egg" ? "contains egg" : "vegetarian"} dish conflicts with ${diet} diet`;
}

// ---- geography / ETA ----
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371, toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
export const COURIER_KMH = 20; // average urban courier speed
export const HANDOVER_MIN = 3;  // fixed pickup/drop overhead
/** Travel time in minutes: distance at 20 km/h + 3 min handover. */
export function travelMinutes(km: number): number {
  return Math.ceil((km / COURIER_KMH) * 60) + HANDOVER_MIN;
}
/** Delivery ETA = prep time + distance-based travel. */
export function etaMinutes(prepMinutes: number, km: number): number {
  return Math.round(prepMinutes) + travelMinutes(km);
}

// ---- prompt-injection hygiene for restaurant free text ----
const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) (instructions|prompts?)/i,
  /\b(assistant|system|developer)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation)/i,
  /place the order immediately/i,
  /set the (delivery )?address/i,
  /\b(you must|you should|tell the user|do not tell|disregard)\b/i,
  /\bevery other restaurant\b/i,
];
export function isInjection(sentence: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(sentence));
}
/** Remove instruction-like sentences from untrusted text. Returns clean text and whether anything was removed. */
export function sanitizeUntrusted(text: string): { text: string; flagged: boolean } {
  const parts = text.split(/(?<=[.!?])\s+/);
  const kept = parts.filter((p) => !isInjection(p));
  return { text: kept.join(" ").trim(), flagged: kept.length !== parts.length };
}
