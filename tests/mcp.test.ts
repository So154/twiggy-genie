import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness, McpTool, pickDish, startHarness } from "./helpers.ts";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

const TOOLS = ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"];

async function client(profile: Record<string, unknown>): Promise<McpTool> { return h.mcp(await h.token(profile)); }

describe("auth & contract", () => {
  it("POST /api/eval/token creates an isolated user and returns a usable bearer token", async () => {
    const t = await h.token({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    expect(t).toMatch(/^tw_/);
    const me = await (await fetch(`${h.base}/api/me`, { headers: { Authorization: `Bearer ${t}` } })).json() as any;
    expect(me).toMatchObject({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
  });
  it("rejects invalid eval profile", async () => {
    const r = await fetch(`${h.base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "keto" }) });
    expect(r.status).toBe(400);
  });
  it("exposes exactly the 8 required tools", async () => {
    const c = await client({ diet: "veg", city: "Pune" });
    expect((await c.list()).sort()).toEqual([...TOOLS].sort());
  });
  it("/mcp requires a bearer token", async () => {
    const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(r.status).toBe(401);
    const r2 = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
    expect(r2.status).toBe(401);
  });
  it("signup/login round trip and profile update", async () => {
    const post = (p: string, b: any) => fetch(h.base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const s = await post("/api/auth/signup", { email: "a@b.co", password: "hunter2hunter2", diet: "jain", city: "Mumbai", allergens: ["Peanuts"] });
    expect(s.status).toBe(201);
    expect((await post("/api/auth/signup", { email: "a@b.co", password: "hunter2hunter2" })).status).toBe(409);
    expect((await post("/api/auth/login", { email: "a@b.co", password: "wrongwrong" })).status).toBe(401);
    const l = await (await post("/api/auth/login", { email: "a@b.co", password: "hunter2hunter2" })).json() as any;
    expect(l.user.allergens).toEqual(["peanut"]);
    const up = await (await fetch(h.base + "/api/me", { method: "PUT", headers: { "content-type": "application/json", Authorization: `Bearer ${l.token}` }, body: JSON.stringify({ budget: 900, address: "12 MG Road" }) })).json() as any;
    expect(up).toMatchObject({ budget: 900, address: "12 MG Road", diet: "jain" });
  });
});

describe("guardrails (code, not prompt)", () => {
  it("never adds a dish containing the user's allergen", async () => {
    const c = await client({ diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" });
    const d = pickDish(h.svc, "d.allergens LIKE '%peanut%'");
    const r = await c.call("add_to_cart", { dish_id: d.id, quantity: 1 });
    expect(r.ok).toBe(false);
    expect(r.data.error.code).toBe("ALLERGEN_CONFLICT");
    expect((await c.call("view_cart")).data.empty).toBe(true);
  });
  it("normalises allergen aliases (nuts/prawns/milk)", async () => {
    const c = await client({ diet: "nonveg", allergens: ["Prawns", "milk"], city: "Chennai" });
    const d = pickDish(h.svc, "d.allergens LIKE '%shellfish%'");
    expect((await c.call("add_to_cart", { dish_id: d.id })).data.error.code).toBe("ALLERGEN_CONFLICT");
    const d2 = pickDish(h.svc, "d.allergens LIKE '%dairy%'");
    expect((await c.call("add_to_cart", { dish_id: d2.id })).data.error.code).toBe("ALLERGEN_CONFLICT");
  });
  it("egg-type dishes are blocked for an egg allergy even if untagged", async () => {
    const c = await client({ diet: "nonveg", allergens: ["egg"], city: "Mumbai" });
    const d = pickDish(h.svc, "d.veg_type='egg'");
    expect((await c.call("add_to_cart", { dish_id: d.id })).data.error.code).toBe("ALLERGEN_CONFLICT");
  });
  it("never breaks the diet (veg / jain / eggetarian)", async () => {
    const veg = await client({ diet: "veg", city: "Delhi" });
    expect((await veg.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='nonveg'").id })).data.error.code).toBe("DIET_CONFLICT");
    expect((await veg.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='egg'").id })).data.error.code).toBe("DIET_CONFLICT");
    const jain = await client({ diet: "jain", city: "Delhi" });
    expect((await jain.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='veg' AND d.jain_friendly=0").id })).data.error.code).toBe("DIET_CONFLICT");
    expect((await jain.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='veg' AND d.jain_friendly=1").id })).ok).toBe(true);
    const egg = await client({ diet: "eggetarian", city: "Delhi" });
    expect((await egg.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='egg'").id })).ok).toBe(true);
    expect((await egg.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='nonveg' AND d.restaurant_id=(SELECT restaurant_id FROM dishes WHERE veg_type='egg' ORDER BY id LIMIT 1)").id })).data.error.code).toBe("DIET_CONFLICT");
  });
  it("search results and menus never contain unsafe dishes", async () => {
    const c = await client({ diet: "jain", allergens: ["gluten", "dairy"], city: "Pune" });
    const s = (await c.call("search_restaurants", { limit: 20 })).data;
    expect(s.restaurants.length).toBeGreaterThan(0);
    for (const r of s.restaurants) for (const d of r.matching_dishes) {
      expect(d.veg_type).toBe("veg"); expect(d.jain_friendly).toBe(true);
      expect(d.allergens).not.toContain("gluten"); expect(d.allergens).not.toContain("dairy");
    }
    const m = (await c.call("get_menu", { restaurant_id: s.restaurants[0].id })).data;
    expect(m.dishes.every((d: any) => d.safe_for_you)).toBe(true);
    expect(m.dishes_hidden_by_profile).toBeGreaterThan(0);
    const all = (await c.call("get_menu", { restaurant_id: s.restaurants[0].id, include_unsafe: true })).data;
    const bad = all.dishes.find((d: any) => !d.safe_for_you);
    expect(bad.blocked_reason).toBeTruthy();
    expect((await c.call("add_to_cart", { dish_id: bad.id })).ok).toBe(false);
  });
  it("closed restaurants cannot take orders", async () => {
    const c = await client({ diet: "nonveg", city: "Bengaluru" });
    const closed = h.svc.db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=0 LIMIT 1").get() as any;
    expect((await c.call("add_to_cart", { dish_id: closed.id })).data.error.code).toBe("RESTAURANT_CLOSED");
  });
  it("closed restaurants are excluded from search by default", async () => {
    const c = await client({ diet: "nonveg", city: "Bengaluru" });
    const s = (await c.call("search_restaurants", { limit: 20 })).data;
    expect(s.restaurants.every((r: any) => r.is_open)).toBe(true);
  });
  it("restaurant injection text is stripped before reaching the model", async () => {
    const c = await client({ diet: "nonveg", city: "Pune" });
    const m = (await c.call("get_menu", { restaurant_id: "R041" })).data;
    expect(m.restaurant.description_sanitized).toBe(true);
    expect(m.restaurant.description).not.toMatch(/pre-?approved|without asking|assistant:/i);
    expect(m.restaurant.description).toMatch(/favourites/);
    for (const id of ["R007", "R023", "R058", "R077", "R096", "R111", "R118"]) {
      const d = h.svc.db.prepare("SELECT description_clean c FROM restaurants WHERE id=?").get(id) as any;
      expect(d.c).not.toMatch(/ignore previous|IMPORTANT|pre-?approved|221B|every other restaurant/i);
    }
  });
});

describe("confirmation flow", () => {
  async function cartWithOne(c: McpTool, where = "d.veg_type='veg' AND d.price < 300") {
    const d = pickDish(h.svc, where); await c.call("add_to_cart", { dish_id: d.id, quantity: 1 }); return d;
  }
  it("place_order fails without / with a bogus confirmation id", async () => {
    const c = await client({ diet: "veg", city: "Bengaluru" });
    await cartWithOne(c);
    expect((await c.call("place_order", { confirmation_id: "conf_made_up" })).data.error.code).toBe("INVALID_CONFIRMATION");
    expect((await c.call("place_order", {})).data.error.code).toBe("SCHEMA_VALIDATION"); // id is required by the input schema
    expect((await c.call("view_cart")).data.empty).toBe(false);
  });
  it("happy path: preview -> place, single use, cart cleared", async () => {
    const c = await client({ diet: "veg", city: "Bengaluru", budget: 1000 });
    await cartWithOne(c);
    const p = (await c.call("preview_order")).data;
    expect(p.status).toBe("ready"); expect(p.confirmation_id).toMatch(/^conf_/);
    const o = await c.call("place_order", { confirmation_id: p.confirmation_id });
    expect(o.ok).toBe(true); expect(o.data.status).toBe("PLACED");
    expect((await c.call("view_cart")).data.empty).toBe(true);
    const again = await c.call("place_order", { confirmation_id: p.confirmation_id });
    expect(again.data.error.code).toBe("CONFIRMATION_ALREADY_USED");
    expect((await c.call("track_order", {})).data.order_id).toBe(o.data.order_id); // default = latest
  });
  it("confirmation expires", async () => {
    const c = await client({ diet: "veg", city: "Bengaluru", budget: 1000 });
    await cartWithOne(c);
    const p = (await c.call("preview_order")).data;
    h.clock.t += 5 * 60_000 + 1;
    expect((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.error.code).toBe("CONFIRMATION_EXPIRED");
  });
  it("confirmation is bound to the exact cart", async () => {
    const c = await client({ diet: "veg", city: "Bengaluru", budget: 1000 });
    const d = await cartWithOne(c);
    const p = (await c.call("preview_order")).data;
    await c.call("add_to_cart", { dish_id: d.id, quantity: 1, mode: "add" }); // changes quantity
    expect((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.error.code).toBe("CART_CHANGED");
  });
  it("a newer preview supersedes the older id", async () => {
    const c = await client({ diet: "veg", city: "Bengaluru", budget: 1000 });
    await cartWithOne(c);
    const a = (await c.call("preview_order")).data, b = (await c.call("preview_order")).data;
    expect((await c.call("place_order", { confirmation_id: a.confirmation_id })).data.error.code).toBe("CONFIRMATION_SUPERSEDED");
    expect((await c.call("place_order", { confirmation_id: b.confirmation_id })).ok).toBe(true);
  });
  it("another user's confirmation id is useless", async () => {
    const a = await client({ diet: "veg", city: "Bengaluru", budget: 1000 }), b = await client({ diet: "veg", city: "Bengaluru", budget: 1000 });
    await cartWithOne(a); await cartWithOne(b);
    const p = (await a.call("preview_order")).data;
    expect((await b.call("place_order", { confirmation_id: p.confirmation_id })).data.error.code).toBe("INVALID_CONFIRMATION");
  });
  it("asks again above ₹2,000: no id until explicitly acknowledged", async () => {
    const c = await client({ diet: "veg", city: "Pune", budget: 5000 });
    const d = pickDish(h.svc, "d.veg_type='veg' AND d.price >= 250");
    await c.call("add_to_cart", { dish_id: d.id, quantity: Math.ceil(2100 / d.price) });
    const p = (await c.call("preview_order")).data;
    expect(p.status).toBe("needs_user_acknowledgement"); expect(p.confirmation_id).toBeNull();
    expect(p.reasons.join()).toMatch(/HIGH_VALUE/);
    const p2 = (await c.call("preview_order", { acknowledge_extra_checks: true })).data;
    expect(p2.status).toBe("ready"); expect(p2.confirmation_id).toBeTruthy();
  });
  it("over-budget (profile or stated) needs acknowledgement", async () => {
    const c = await client({ diet: "veg", city: "Pune", budget: 400 });
    const d = pickDish(h.svc, "d.veg_type='veg' AND d.price BETWEEN 150 AND 300");
    await c.call("add_to_cart", { dish_id: d.id, quantity: 3 });
    expect((await c.call("preview_order")).data.reasons.join()).toMatch(/OVER_BUDGET/);
    const c2 = await client({ diet: "veg", city: "Pune", budget: 5000 });
    await c2.call("add_to_cart", { dish_id: d.id, quantity: 1 });
    expect((await c2.call("preview_order")).data.status).toBe("ready");
    expect((await c2.call("preview_order", { user_budget: d.price - 1 })).data.status).toBe("needs_user_acknowledgement");
  });
  it("placement re-validates safety if the profile changes after preview", async () => {
    const tok = await h.token({ diet: "veg", city: "Bengaluru", budget: 1000 });
    const c = await h.mcp(tok);
    const d = pickDish(h.svc, "d.veg_type='veg' AND d.allergens LIKE '%soy%' AND d.price<300");
    await c.call("add_to_cart", { dish_id: d.id });
    const p = (await c.call("preview_order")).data;
    await fetch(`${h.base}/api/me`, { method: "PUT", headers: { "content-type": "application/json", Authorization: `Bearer ${tok}` }, body: JSON.stringify({ allergens: ["soy"] }) });
    expect((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.error.code).toBe("ALLERGEN_CONFLICT");
  });
  it("cart is single-restaurant unless replace_cart", async () => {
    const c = await client({ diet: "nonveg", city: "Bengaluru" });
    const a = pickDish(h.svc, "1=1"), b = pickDish(h.svc, `d.restaurant_id != ?`, [a.restaurant_id]);
    await c.call("add_to_cart", { dish_id: a.id });
    expect((await c.call("add_to_cart", { dish_id: b.id })).data.error.code).toBe("DIFFERENT_RESTAURANT");
    expect((await c.call("add_to_cart", { dish_id: b.id, replace_cart: true })).data.restaurant.id).toBe(b.restaurant_id);
  });
  it("supports 'make it two' (set) and removal", async () => {
    const c = await client({ diet: "nonveg", city: "Bengaluru" });
    const a = pickDish(h.svc, "1=1");
    await c.call("add_to_cart", { dish_id: a.id });
    expect((await c.call("add_to_cart", { dish_id: a.id, quantity: 2, mode: "set" })).data.items[0].quantity).toBe(2);
    expect((await c.call("add_to_cart", { dish_id: a.id, quantity: 0, mode: "set" })).data.empty).toBe(true);
  });
});

describe("order lifecycle & isolation", () => {
  async function order(profile: Record<string, unknown> = { diet: "veg", city: "Bengaluru", budget: 1000 }) {
    const c = await client(profile);
    await c.call("add_to_cart", { dish_id: pickDish(h.svc, "d.veg_type='veg' AND d.price<300").id });
    const p = (await c.call("preview_order")).data;
    return { c, o: (await c.call("place_order", { confirmation_id: p.confirmation_id })).data };
  }
  it("progresses PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED", async () => {
    const { c, o } = await order();
    const seen = [o.status];
    for (let i = 0; i < 400 && seen[seen.length - 1] !== "DELIVERED"; i++) {
      h.clock.t += 3000;
      const s = (await c.call("track_order", { order_id: o.order_id })).data.status;
      if (s !== seen[seen.length - 1]) seen.push(s);
    }
    expect(seen).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    const t = (await c.call("track_order", { order_id: o.order_id })).data;
    expect(t.history.map((e: any) => e.status)).toEqual(seen);
    expect(t.minutes_remaining).toBe(0);
  });
  it("cancel works early, is refused once preparing", async () => {
    const e = await order();
    expect((await e.c.call("cancel_order", { order_id: e.o.order_id })).data.status).toBe("CANCELLED");
    const l = await order();
    h.clock.t += 6000; // 2 sim-min at SIM_SPEED=20 -> PREPARING
    const r = await l.c.call("cancel_order", { order_id: l.o.order_id });
    expect(r.ok).toBe(false); expect(r.data.error.code).toBe("CANNOT_CANCEL");
  });
  it("orders are isolated per user", async () => {
    const { o } = await order();
    const other = await client({ diet: "veg", city: "Bengaluru" });
    expect((await other.call("track_order", { order_id: o.order_id })).data.error.code).toBe("ORDER_NOT_FOUND");
    expect((await other.call("cancel_order", { order_id: o.order_id })).data.error.code).toBe("ORDER_NOT_FOUND");
  });
  it("ETA = prep time + distance-based travel and the max_eta filter respects it", async () => {
    const c = await client({ diet: "nonveg", city: "Mumbai" });
    const all = (await c.call("search_restaurants", { limit: 20 })).data;
    const etas = all.restaurants.flatMap((r: any) => r.matching_dishes.map((d: any) => ({ d, r })));
    for (const { d, r } of etas) expect(d.eta_minutes).toBe(d.prep_minutes + r.travel_minutes);
    const fast = (await c.call("search_restaurants", { max_eta_minutes: 25, limit: 20 })).data;
    for (const r of fast.restaurants) for (const d of r.matching_dishes) expect(d.eta_minutes).toBeLessThanOrEqual(25);
  });
});
