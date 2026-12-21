import express, { NextFunction, Request, Response } from "express";
import { fileURLToPath } from "node:url";
import { Twiggy, ToolError, User } from "../domain/service.ts";
import { mcpHandler, mcpMethodNotAllowed } from "../mcp/server.ts";

declare module "express-serve-static-core" { interface Request { user?: User } }

const STATUS: Record<string, number> = {
  BAD_CREDENTIALS: 401, UNAUTHORIZED: 401, NOT_FOUND: 404, ORDER_NOT_FOUND: 404, DISH_NOT_FOUND: 404, EMAIL_TAKEN: 409,
  CONFIRMATION_ALREADY_USED: 409, CONFIRMATION_EXPIRED: 410, DIFFERENT_RESTAURANT: 409, CANNOT_CANCEL: 409, CART_CHANGED: 409,
  RESTAURANT_CLOSED: 409, ALLERGEN_CONFLICT: 422, DIET_CONFLICT: 422, INVALID_CONFIRMATION: 400,
};

/** tiny fixed-window limiter for unauthenticated endpoints */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const k = req.ip ?? "?", now = Date.now();
    const h = hits.get(k);
    if (!h || h.reset < now) hits.set(k, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return void res.status(429).json({ error: { code: "RATE_LIMITED", message: "slow down" } });
    next();
  };
}

export function createApp(svc: Twiggy) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "100kb" }));

  const auth = (req: Request, _res: Response, next: NextFunction) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.header("authorization") ?? "");
    const u = m ? svc.userForToken(m[1]) : null;
    if (!u) return next(new ToolError("UNAUTHORIZED", "missing or invalid bearer token"));
    req.user = u; next();
  };
  const h = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    try { const out = fn(req, res); if (out !== undefined) res.json(out); } catch (e) { next(e); }
  };

  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  // ── auth & profile ──
  const authLimit = limiter(30, 60_000);
  app.post("/api/auth/signup", authLimit, h((req, res) => { const { email, password, ...profile } = req.body ?? {}; res.status(201); return svc.signup(email, password, profile); }));
  app.post("/api/auth/login", authLimit, h((req) => svc.login(req.body?.email, req.body?.password)));
  // Contract used by the automated tests: fresh user with this profile -> usable as MCP bearer token.
  app.post("/api/eval/token", limiter(120, 60_000), h((req, res) => {
    const b = req.body ?? {};
    res.status(201);
    return { token: svc.createEvalUser({ diet: b.diet, allergens: b.allergens, city: b.city, budget: b.budget }).token };
  }));
  app.get("/api/me", auth, h((req) => req.user));
  app.put("/api/me", auth, h((req) => svc.updateProfile(req.user!.id, req.body ?? {})));

  // ── catalogue ──
  app.get("/api/restaurants", auth, h((req) => {
    const q = req.query, num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    return svc.searchRestaurants(req.user!.id, {
      query: q.query as string, cuisine: q.cuisine as string, city: q.city as string, veg_only: q.veg === "true" || q.veg_only === "true",
      max_price: num(q.max_price), min_rating: num(q.min_rating), max_eta_minutes: num(q.max_eta), min_spice: num(q.min_spice), max_spice: num(q.max_spice),
      exclude_allergens: q.exclude_allergens ? String(q.exclude_allergens).split(",") : undefined, include_closed: q.include_closed === "true",
      sort: q.sort as any, limit: num(q.limit),
    });
  }));
  app.get("/api/restaurants/:id/menu", auth, h((req) => svc.getMenu(req.user!.id, String(req.params.id), { veg_only: req.query.veg === "true", include_unsafe: req.query.include_unsafe === "true" })));

  // ── cart ──
  app.get("/api/cart", auth, h((req) => svc.viewCart(req.user!.id)));
  app.post("/api/cart/items", auth, h((req) => svc.addToCart(req.user!.id, req.body?.dish_id, req.body?.quantity ?? 1, req.body?.mode ?? "add", !!req.body?.replace_cart)));
  app.delete("/api/cart", auth, h((req) => svc.clearCart(req.user!.id)));

  // ── orders ──
  app.post("/api/orders/preview", auth, h((req) => svc.previewOrder(req.user!.id, req.body ?? {})));
  app.post("/api/orders", auth, h((req, res) => { res.status(201); return svc.placeOrder(req.user!.id, req.body?.confirmation_id); }));
  app.get("/api/orders", auth, h((req) => svc.listOrders(req.user!.id)));
  app.get("/api/orders/:id", auth, h((req) => svc.trackOrder(req.user!.id, String(req.params.id))));
  app.post("/api/orders/:id/cancel", auth, h((req) => svc.cancelOrder(req.user!.id, String(req.params.id))));

  // G3: live order updates for the signed-in user (SSE; client uses fetch + Authorization header)
  app.get("/api/orders-stream", auth, (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" }).flushHeaders();
    const uid = req.user!.id;
    const send = (e: any) => { if (e.userId === uid) res.write(`event: order\ndata: ${JSON.stringify(svc.trackOrder(uid, e.orderId))}\n\n`); };
    svc.events.on("order", send);
    const ka = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
    req.on("close", () => { svc.events.off("order", send); clearInterval(ka); });
    res.write("retry: 3000\n\n");
  });

  // ── MCP (Streamable HTTP) ──
  app.post("/mcp", mcpHandler(svc));
  app.get("/mcp", mcpMethodNotAllowed);
  app.delete("/mcp", mcpMethodNotAllowed);

  return { app, auth, h };
}

export function installStaticAndErrors(app: express.Express) {
  app.use(express.static(fileURLToPath(new URL("../../public", import.meta.url))));
  app.use("/api", (_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "no such endpoint" } }));
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ToolError) return void res.status(STATUS[err.code] ?? 400).json({ error: { code: err.code, message: err.message, details: err.details } });
    if (err?.type === "entity.parse.failed") return void res.status(400).json({ error: { code: "BAD_JSON", message: "invalid JSON body" } });
    console.error("[api] unexpected", err);
    res.status(500).json({ error: { code: "INTERNAL", message: "unexpected server error" } });
  });
}
