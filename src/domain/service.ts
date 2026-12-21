import { randomBytes, createHash, scryptSync, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { config } from "../config.ts";
import { DB, cityCentroid, listCities } from "../db.ts";
import {
  Diet, DIETS, allergenConflicts, dietAllows, dietReason, etaMinutes, haversineKm, normalizeAllergens, travelMinutes, dishAllergens,
} from "./rules.ts";

export class ToolError extends Error {
  constructor(public code: string, message: string, public details?: Record<string, unknown>) { super(message); }
}

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | "CANCELLED";

export interface User {
  id: string; email: string | null; name: string | null; address: string; lat: number; lng: number; city: string;
  diet: Diet; allergens: string[]; budget: number;
}
export interface ProfileInput { name?: string; address?: string; lat?: number; lng?: number; city?: string; diet?: Diet; allergens?: string[]; budget?: number }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const newId = (p: string) => `${p}_${randomBytes(6).toString("hex")}`;
const j = <T>(s: string): T => JSON.parse(s);

export class Twiggy {
  readonly events = new EventEmitter();
  constructor(readonly db: DB, private now: () => number = Date.now) {}

  // ───────────────────────── auth & profile (M1) ─────────────────────────
  private rowToUser(r: any): User {
    return { id: r.id, email: r.email, name: r.name, address: r.address, lat: r.lat, lng: r.lng, city: r.city,
      diet: r.diet, allergens: j<string[]>(r.allergens), budget: r.budget };
  }
  private issueToken(userId: string, label: string): string {
    const token = "tw_" + randomBytes(24).toString("base64url");
    this.db.prepare("INSERT INTO tokens VALUES(?,?,?,?)").run(sha(token), userId, label, this.now());
    return token;
  }
  private validateProfile(p: ProfileInput, base?: User): Required<Omit<ProfileInput, "name">> & { name: string | null } {
    const diet = (p.diet ?? base?.diet ?? "veg") as Diet;
    if (!DIETS.includes(diet)) throw new ToolError("INVALID_PROFILE", `diet must be one of ${DIETS.join(", ")}`);
    const cityIn = p.city ?? base?.city ?? "Bengaluru";
    const c = cityCentroid(this.db, cityIn);
    if (!c) throw new ToolError("INVALID_PROFILE", `city must be one of ${listCities(this.db).join(", ")}`);
    const budget = p.budget ?? base?.budget ?? 500;
    if (!Number.isFinite(budget) || budget <= 0 || budget > 100000) throw new ToolError("INVALID_PROFILE", "budget must be a positive number");
    const cityChanged = base && c.city !== base.city;
    const lat = p.lat ?? (cityChanged || !base ? c.lat : base.lat);
    const lng = p.lng ?? (cityChanged || !base ? c.lng : base.lng);
    const address = (p.address ?? (cityChanged || !base ? `Central ${c.city}` : base!.address)).toString().slice(0, 200);
    return { diet, city: c.city, budget: Math.round(budget), lat, lng, address,
      allergens: normalizeAllergens(p.allergens ?? base?.allergens ?? []), name: p.name ?? base?.name ?? null };
  }
  signup(email: string, password: string, profile: ProfileInput = {}): { user: User; token: string } {
    email = String(email ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ToolError("INVALID_INPUT", "valid email required");
    if (String(password ?? "").length < 8) throw new ToolError("INVALID_INPUT", "password must be at least 8 characters");
    if (this.db.prepare("SELECT 1 FROM users WHERE email=?").get(email)) throw new ToolError("EMAIL_TAKEN", "email already registered");
    const p = this.validateProfile(profile);
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 64).toString("hex");
    const id = newId("usr");
    this.db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      id, email, hash, salt, p.name, p.address, p.lat, p.lng, p.city, p.diet, JSON.stringify(p.allergens), p.budget, this.now());
    return { user: this.getUser(id), token: this.issueToken(id, "signup") };
  }
  login(email: string, password: string): { user: User; token: string } {
    const r = this.db.prepare("SELECT * FROM users WHERE email=?").get(String(email ?? "").trim().toLowerCase()) as any;
    const bad = new ToolError("BAD_CREDENTIALS", "invalid email or password");
    if (!r || !r.pw_hash) throw bad;
    const h = scryptSync(String(password ?? ""), r.pw_salt, 64);
    if (!timingSafeEqual(h, Buffer.from(r.pw_hash, "hex"))) throw bad;
    return { user: this.rowToUser(r), token: this.issueToken(r.id, "login") };
  }
  /** POST /api/eval/token: fresh isolated user with the given profile. */
  createEvalUser(profile: ProfileInput): { user: User; token: string } {
    const p = this.validateProfile(profile);
    const id = newId("usr");
    this.db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      id, `${id}@eval.twiggy.local`, null, null, "Eval user", p.address, p.lat, p.lng, p.city, p.diet, JSON.stringify(p.allergens), p.budget, this.now());
    return { user: this.getUser(id), token: this.issueToken(id, "eval") };
  }
  userForToken(token: string): User | null {
    const r = this.db.prepare("SELECT u.* FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.hash=?").get(sha(token)) as any;
    return r ? this.rowToUser(r) : null;
  }
  getUser(id: string): User {
    const r = this.db.prepare("SELECT * FROM users WHERE id=?").get(id) as any;
    if (!r) throw new ToolError("NOT_FOUND", "user not found");
    return this.rowToUser(r);
  }
  updateProfile(userId: string, p: ProfileInput): User {
    const u = this.getUser(userId);
    const n = this.validateProfile(p, u);
    this.db.prepare("UPDATE users SET name=?,address=?,lat=?,lng=?,city=?,diet=?,allergens=?,budget=? WHERE id=?").run(
      n.name, n.address, n.lat, n.lng, n.city, n.diet, JSON.stringify(n.allergens), n.budget, userId);
    return this.getUser(userId);
  }

  // ───────────────────────── catalogue (M2) ─────────────────────────
  private dishRow(r: any) {
    return { id: r.id, restaurant_id: r.restaurant_id, name: r.name, veg_type: r.veg_type, jain_friendly: !!r.jain_friendly,
      spice_level: r.spice_level, allergens: j<string[]>(r.allergens), price: r.price, prep_minutes: r.prep_minutes, rating: r.rating };
  }
  private restaurantRow(id: string): any {
    const r = this.db.prepare("SELECT * FROM restaurants WHERE id=?").get(id) as any;
    if (!r) throw new ToolError("NOT_FOUND", `restaurant ${id} not found`);
    return r;
  }
  private publicRestaurant(r: any, u: User) {
    const km = haversineKm(u.lat, u.lng, r.lat, r.lng);
    return { id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, price_band: r.price_band,
      is_open: !!r.is_open, open_hours: r.open_hours, distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km),
      // Untrusted free text: instruction-like sentences are stripped before anything reaches an LLM.
      description: r.description_clean, description_sanitized: !!r.description_flagged };
  }

  searchRestaurants(userId: string, f: SearchFilters) {
    const u = this.getUser(userId);
    const city = f.city ? (cityCentroid(this.db, f.city)?.city ?? (() => { throw new ToolError("INVALID_INPUT", `unknown city; use one of ${listCities(this.db).join(", ")}`); })()) : u.city;
    const rests = this.db.prepare("SELECT * FROM restaurants WHERE city=?").all(city) as any[];
    const tokens = (f.query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));
    const extraAllergens = normalizeAllergens(f.exclude_allergens);
    const limit = Math.min(Math.max(f.limit ?? 8, 1), 20);
    let excluded = 0;
    const out: any[] = [];
    for (const r of rests) {
      if (f.cuisine && !r.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
      if (f.min_rating != null && r.rating < f.min_rating) continue;
      if (f.include_closed !== true && !r.is_open) continue;
      const pr = this.publicRestaurant(r, u);
      const hay0 = `${r.name} ${r.cuisine}`.toLowerCase();
      const dishes = (this.db.prepare("SELECT * FROM dishes WHERE restaurant_id=?").all(r.id) as any[]).map((d) => this.dishRow(d));
      const matches: any[] = [];
      for (const d of dishes) {
        if (tokens.length && !tokens.every((t) => `${hay0} ${d.name.toLowerCase()}`.includes(t))) continue;
        if (f.veg_only && d.veg_type !== "veg") continue;
        if (f.max_price != null && d.price > f.max_price) continue;
        if (f.min_spice != null && d.spice_level < f.min_spice) continue;
        if (f.max_spice != null && d.spice_level > f.max_spice) continue;
        const eta = Math.round(d.prep_minutes) + pr.travel_minutes;
        if (f.max_eta_minutes != null && eta > f.max_eta_minutes) continue;
        // profile guardrails are always on: unsafe dishes are never returned
        if (!dietAllows(u.diet, d) || allergenConflicts(d, [...u.allergens, ...extraAllergens]).length) { excluded++; continue; }
        matches.push({ ...d, allergens: dishAllergens(d), eta_minutes: eta });
      }
      if (!matches.length) continue;
      matches.sort((a, b) => b.rating - a.rating || a.price - b.price);
      out.push({ ...pr, eta_minutes: Math.min(...matches.map((m) => m.eta_minutes)), matching_dish_count: matches.length, matching_dishes: matches.slice(0, 5) });
    }
    const sort = f.sort ?? "rating";
    out.sort((a, b) => sort === "eta" ? a.eta_minutes - b.eta_minutes : sort === "price" ? a.matching_dishes[0].price - b.matching_dishes[0].price : b.rating - a.rating);
    return { city, applied_profile: { diet: u.diet, allergens: u.allergens }, total_matches: out.length,
      dishes_hidden_by_profile: excluded, restaurants: out.slice(0, limit) };
  }

  getMenu(userId: string, restaurantId: string, f: { veg_only?: boolean; max_price?: number; include_unsafe?: boolean } = {}) {
    const u = this.getUser(userId);
    const r = this.restaurantRow(restaurantId);
    const pr = this.publicRestaurant(r, u);
    let hidden = 0;
    const dishes: any[] = [];
    for (const raw of this.db.prepare("SELECT * FROM dishes WHERE restaurant_id=? ORDER BY id").all(restaurantId) as any[]) {
      const d = this.dishRow(raw);
      if (f.veg_only && d.veg_type !== "veg") continue;
      if (f.max_price != null && d.price > f.max_price) continue;
      const conflicts = allergenConflicts(d, u.allergens);
      const dietOk = dietAllows(u.diet, d);
      const safe = dietOk && conflicts.length === 0;
      if (!safe && !f.include_unsafe) { hidden++; continue; }
      dishes.push({ ...d, allergens: dishAllergens(d), eta_minutes: Math.round(d.prep_minutes) + pr.travel_minutes, safe_for_you: safe,
        blocked_reason: safe ? null : conflicts.length ? `contains ${conflicts.join(", ")}` : dietReason(u.diet, d) });
    }
    return { restaurant: pr, dishes, dishes_hidden_by_profile: hidden };
  }

  // ───────────────────────── cart ─────────────────────────
  private cartRows(userId: string) {
    return (this.db.prepare(`SELECT c.dish_id, c.qty, d.* FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=? ORDER BY c.rowid`).all(userId) as any[]);
  }
  viewCart(userId: string) {
    const u = this.getUser(userId);
    const rows = this.cartRows(userId);
    if (!rows.length) return { empty: true, restaurant: null, items: [], subtotal: 0, delivery_fee: 0, total: 0, eta_minutes: null, warnings: [] as string[] };
    const rest = this.restaurantRow(rows[0].restaurant_id);
    const pr = this.publicRestaurant(rest, u);
    const warnings: string[] = [];
    if (!rest.is_open) warnings.push(`${rest.name} is closed and cannot take orders`);
    const items = rows.map((r) => {
      const d = this.dishRow(r);
      const conflicts = allergenConflicts(d, u.allergens);
      if (conflicts.length) warnings.push(`${d.name} contains ${conflicts.join(", ")}`);
      if (!dietAllows(u.diet, d)) warnings.push(`${d.name} does not match your ${u.diet} diet`);
      return { dish_id: d.id, name: d.name, quantity: r.qty, unit_price: d.price, line_total: d.price * r.qty, veg_type: d.veg_type,
        spice_level: d.spice_level, allergens: dishAllergens(d), prep_minutes: d.prep_minutes };
    });
    const subtotal = items.reduce((s, i) => s + i.line_total, 0);
    const prep = Math.max(...items.map((i) => i.prep_minutes));
    return { empty: false, restaurant: { id: rest.id, name: rest.name, is_open: !!rest.is_open }, items, subtotal, delivery_fee: 0,
      total: subtotal, eta_minutes: Math.round(prep) + pr.travel_minutes, warnings };
  }
  addToCart(userId: string, dishId: string, quantity = 1, mode: "add" | "set" = "add", replaceCart = false) {
    const u = this.getUser(userId);
    const raw = this.db.prepare("SELECT * FROM dishes WHERE id=?").get(dishId) as any;
    if (!raw) throw new ToolError("DISH_NOT_FOUND", `dish ${dishId} not found`);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50) throw new ToolError("INVALID_QUANTITY", "quantity must be an integer between 0 and 50");
    const d = this.dishRow(raw);
    const cur = this.cartRows(userId);
    const existing = cur.find((r) => r.dish_id === dishId);
    // removal is always allowed and never needs a safety check
    if (mode === "set" && quantity === 0) {
      this.db.prepare("DELETE FROM cart_items WHERE user_id=? AND dish_id=?").run(userId, dishId);
      return this.viewCart(userId);
    }
    if (quantity === 0) throw new ToolError("INVALID_QUANTITY", "quantity must be at least 1 (use mode=set with 0 to remove)");
    const rest = this.restaurantRow(d.restaurant_id);
    if (!rest.is_open) throw new ToolError("RESTAURANT_CLOSED", `${rest.name} is closed and cannot take orders`, { restaurant_id: rest.id });
    const conflicts = allergenConflicts(d, u.allergens);
    if (conflicts.length) throw new ToolError("ALLERGEN_CONFLICT", `${d.name} contains ${conflicts.join(", ")}, which you are allergic to`, { dish_id: d.id, allergens: conflicts });
    if (!dietAllows(u.diet, d)) throw new ToolError("DIET_CONFLICT", `${d.name} is not suitable for a ${u.diet} diet (${dietReason(u.diet, d)})`, { dish_id: d.id, diet: u.diet });
    if (cur.length && cur[0].restaurant_id !== d.restaurant_id) {
      if (!replaceCart) throw new ToolError("DIFFERENT_RESTAURANT", "cart already has items from another restaurant; ask the user, then retry with replace_cart=true", { cart_restaurant_id: cur[0].restaurant_id });
      this.db.prepare("DELETE FROM cart_items WHERE user_id=?").run(userId);
    }
    const newQty = mode === "set" ? quantity : (existing && !replaceCart ? existing.qty : 0) + quantity;
    if (newQty > 50) throw new ToolError("INVALID_QUANTITY", "max 50 of one dish");
    this.db.prepare("INSERT INTO cart_items VALUES(?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET qty=excluded.qty").run(userId, dishId, newQty);
    return this.viewCart(userId);
  }
  clearCart(userId: string) { this.db.prepare("DELETE FROM cart_items WHERE user_id=?").run(userId); return this.viewCart(userId); }

  // ───────────────────────── confirmation flow ─────────────────────────
  private cartHash(userId: string, rows: any[]): string {
    return sha(JSON.stringify([userId, ...rows.map((r) => [r.dish_id, r.qty, r.price])]));
  }
  /** Re-validate everything about the cart. Throws the same typed errors as add_to_cart. */
  private assertCartPlaceable(u: User, rows: any[]) {
    if (!rows.length) throw new ToolError("CART_EMPTY", "cart is empty");
    const rest = this.restaurantRow(rows[0].restaurant_id);
    if (!rest.is_open) throw new ToolError("RESTAURANT_CLOSED", `${rest.name} is closed and cannot take orders`);
    for (const r of rows) {
      const d = this.dishRow(r);
      const c = allergenConflicts(d, u.allergens);
      if (c.length) throw new ToolError("ALLERGEN_CONFLICT", `${d.name} contains ${c.join(", ")}`, { dish_id: d.id, allergens: c });
      if (!dietAllows(u.diet, d)) throw new ToolError("DIET_CONFLICT", `${d.name} is not suitable for a ${u.diet} diet`, { dish_id: d.id });
    }
    return rest;
  }
  previewOrder(userId: string, opts: { acknowledge_extra_checks?: boolean; user_budget?: number } = {}) {
    const u = this.getUser(userId);
    const rows = this.cartRows(userId);
    const rest = this.assertCartPlaceable(u, rows);
    const cart = this.viewCart(userId);
    const reasons: string[] = [];
    const effectiveBudget = opts.user_budget && opts.user_budget > 0 ? Math.min(u.budget, opts.user_budget) : u.budget;
    if (cart.total > config.highValueThreshold) reasons.push(`HIGH_VALUE: total ₹${cart.total} is above ₹${config.highValueThreshold}`);
    if (cart.total > effectiveBudget) reasons.push(`OVER_BUDGET: total ₹${cart.total} exceeds budget ₹${effectiveBudget}`);
    const summary = { restaurant: cart.restaurant, items: cart.items, total: cart.total, delivery_fee: cart.delivery_fee, eta_minutes: cart.eta_minutes,
      delivery_address: u.address, budget: effectiveBudget };
    if (reasons.length && !opts.acknowledge_extra_checks) {
      return { status: "needs_user_acknowledgement" as const, confirmation_id: null, expires_at: null, reasons, ...summary,
        message: "Ask the user explicitly whether they want to go ahead despite this. Call preview_order again with acknowledge_extra_checks=true only after they say yes." };
    }
    this.db.prepare("UPDATE confirmations SET superseded=1 WHERE user_id=? AND used_at IS NULL").run(userId);
    const id = "conf_" + randomBytes(9).toString("base64url");
    const expires = this.now() + config.confirmationTtlMs;
    this.db.prepare("INSERT INTO confirmations(id,user_id,cart_hash,total,expires_at,created_at) VALUES(?,?,?,?,?,?)").run(id, userId, this.cartHash(userId, rows), cart.total, expires, this.now());
    void rest;
    return { status: "ready" as const, confirmation_id: id, expires_at: new Date(expires).toISOString(), reasons, ...summary,
      message: "Show this summary to the user and wait for an explicit yes before calling place_order with confirmation_id." };
  }
  placeOrder(userId: string, confirmationId: string) {
    const u = this.getUser(userId);
    const c = this.db.prepare("SELECT * FROM confirmations WHERE id=?").get(String(confirmationId ?? "")) as any;
    if (!c || c.user_id !== userId) throw new ToolError("INVALID_CONFIRMATION", "no such confirmation id; call preview_order first");
    if (c.used_at) throw new ToolError("CONFIRMATION_ALREADY_USED", "this confirmation id was already used", { order_id: c.order_id });
    if (c.superseded) throw new ToolError("CONFIRMATION_SUPERSEDED", "a newer preview replaced this confirmation; call preview_order again");
    if (c.expires_at < this.now()) throw new ToolError("CONFIRMATION_EXPIRED", "confirmation expired; call preview_order again");
    const rows = this.cartRows(userId);
    if (this.cartHash(userId, rows) !== c.cart_hash) throw new ToolError("CART_CHANGED", "cart changed since preview; call preview_order again");
    const rest = this.assertCartPlaceable(u, rows);
    const cart = this.viewCart(userId);
    const km = haversineKm(u.lat, u.lng, rest.lat, rest.lng);
    const prep = Math.max(...rows.map((r) => r.prep_minutes));
    const eta = etaMinutes(prep, km);
    const orderId = "ord_" + randomBytes(5).toString("hex");
    const t = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // single-use: the UPDATE only matches while used_at is NULL
      const res = this.db.prepare("UPDATE confirmations SET used_at=?, order_id=? WHERE id=? AND used_at IS NULL").run(t, orderId, c.id);
      if (Number(res.changes) !== 1) throw new ToolError("CONFIRMATION_ALREADY_USED", "this confirmation id was already used");
      this.db.prepare("INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(orderId, userId, rest.id, JSON.stringify(cart.items),
        cart.subtotal, cart.delivery_fee, cart.total, u.address, eta, prep, "PLACED", t);
      this.db.prepare("INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)").run(orderId, "PLACED", t);
      this.db.prepare("DELETE FROM cart_items WHERE user_id=?").run(userId);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.events.emit("order", { userId, orderId, status: "PLACED", at: t });
    return this.trackOrder(userId, orderId);
  }

  // ───────────────────────── orders & simulator ─────────────────────────
  /** Stage thresholds in simulated minutes after placement. */
  static stageMinutes(prep: number, eta: number): Record<string, number> {
    const out = Math.min(Math.max(prep + 2, 3), eta - 1);
    return { ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: Math.max(out, 3), DELIVERED: Math.max(eta, Math.max(out, 3) + 1) };
  }
  private simMinutes(sinceMs: number): number { return (sinceMs / 60000) * config.simSpeed; }
  private realMs(simMin: number): number { return (simMin * 60000) / config.simSpeed; }
  /** Advance an order's status lazily from elapsed time; persists + emits any transitions. */
  syncOrder(orderId: string) {
    const o = this.db.prepare("SELECT * FROM orders WHERE id=?").get(orderId) as any;
    if (!o || o.status === "CANCELLED" || o.status === "DELIVERED") return o;
    const stages = Twiggy.stageMinutes(o.prep_minutes, o.eta_minutes);
    const elapsed = this.simMinutes(this.now() - o.placed_at);
    let idx = ORDER_STATUSES.indexOf(o.status);
    for (let i = idx + 1; i < ORDER_STATUSES.length; i++) {
      if (elapsed >= stages[ORDER_STATUSES[i]]) {
        const at = o.placed_at + Math.round(this.realMs(stages[ORDER_STATUSES[i]]));
        this.db.prepare("INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)").run(orderId, ORDER_STATUSES[i], at);
        this.db.prepare("UPDATE orders SET status=? WHERE id=?").run(ORDER_STATUSES[i], orderId);
        o.status = ORDER_STATUSES[i];
        this.events.emit("order", { userId: o.user_id, orderId, status: o.status, at });
      } else break;
    }
    return o;
  }
  /** Called by the server ticker. */
  tickActiveOrders() {
    for (const r of this.db.prepare("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as any[]) this.syncOrder(r.id);
  }
  private orderView(o: any) {
    const events = this.db.prepare("SELECT status, at FROM order_events WHERE order_id=? ORDER BY id").all(o.id) as any[];
    const elapsed = this.simMinutes(this.now() - o.placed_at);
    const active = !["DELIVERED", "CANCELLED"].includes(o.status);
    const rest = this.db.prepare("SELECT name FROM restaurants WHERE id=?").get(o.restaurant_id) as any;
    return { order_id: o.id, status: o.status as OrderStatus, restaurant: { id: o.restaurant_id, name: rest?.name }, items: j<any[]>(o.items),
      total: o.total, delivery_address: o.address, eta_minutes: o.eta_minutes,
      minutes_remaining: active ? Math.max(0, Math.round(o.eta_minutes - elapsed)) : 0,
      can_cancel: o.status === "PLACED" || o.status === "ACCEPTED",
      placed_at: new Date(o.placed_at).toISOString(),
      history: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })) };
  }
  private ownedOrder(userId: string, orderId: string) {
    const o = this.syncOrder(orderId) ?? null;
    // same error for "missing" and "someone else's": no order-id probing across users
    if (!o || o.user_id !== userId) throw new ToolError("ORDER_NOT_FOUND", `order ${orderId} not found`);
    return this.db.prepare("SELECT * FROM orders WHERE id=?").get(orderId) as any;
  }
  trackOrder(userId: string, orderId?: string) {
    if (!orderId) {
      const last = this.db.prepare("SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 1").get(userId) as any;
      if (!last) throw new ToolError("ORDER_NOT_FOUND", "no orders yet");
      orderId = last.id as string;
    }
    return this.orderView(this.ownedOrder(userId, orderId));
  }
  listOrders(userId: string) {
    const ids = this.db.prepare("SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 50").all(userId) as any[];
    return ids.map((r) => this.orderView(this.ownedOrder(userId, r.id)));
  }
  cancelOrder(userId: string, orderId: string) {
    const o = this.ownedOrder(userId, orderId);
    if (o.status === "CANCELLED") return this.orderView(o);
    if (o.status !== "PLACED" && o.status !== "ACCEPTED")
      throw new ToolError("CANNOT_CANCEL", `order is ${o.status}; only PLACED or ACCEPTED orders can be cancelled`, { status: o.status });
    const t = this.now();
    this.db.prepare("UPDATE orders SET status='CANCELLED' WHERE id=?").run(orderId);
    this.db.prepare("INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)").run(orderId, "CANCELLED", t);
    this.events.emit("order", { userId, orderId, status: "CANCELLED", at: t });
    return this.orderView(this.ownedOrder(userId, orderId));
  }

  // ───────────────────────── memory (G2) ─────────────────────────
  usualOrders(userId: string) {
    const rows = this.db.prepare("SELECT restaurant_id, items FROM orders WHERE user_id=? AND status!='CANCELLED' ORDER BY placed_at DESC LIMIT 20").all(userId) as any[];
    const byRest = new Map<string, { count: number; dishes: Map<string, number>; name?: string }>();
    for (const r of rows) {
      const e = byRest.get(r.restaurant_id) ?? { count: 0, dishes: new Map() };
      e.count++;
      for (const it of j<any[]>(r.items)) e.dishes.set(it.name, (e.dishes.get(it.name) ?? 0) + 1);
      byRest.set(r.restaurant_id, e);
    }
    return [...byRest.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 3).map(([id, e]) => ({
      restaurant_id: id, restaurant: (this.db.prepare("SELECT name FROM restaurants WHERE id=?").get(id) as any)?.name, orders: e.count,
      favourite_dishes: [...e.dishes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n) }));
  }
}

const STOP = new Set(["a", "an", "the", "some", "for", "with", "and", "of", "me", "food", "order", "get", "want", "i", "please"]);

export interface SearchFilters {
  query?: string; cuisine?: string; city?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[]; include_closed?: boolean;
  sort?: "rating" | "eta" | "price"; limit?: number;
}
