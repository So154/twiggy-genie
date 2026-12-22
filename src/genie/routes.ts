import type { Express, Request, Response, NextFunction } from "express";
import { config } from "../config.ts";
import type { Twiggy } from "../domain/service.ts";
import { AgentEvent, GateState, newGate, runTurn, trimHistory } from "./agent.ts";
import type { ChatMessage } from "./llm.ts";

interface Conv { messages: ChatMessage[]; gate: GateState }

export function mountGenie(app: Express, svc: Twiggy, auth: (req: Request, res: Response, next: NextFunction) => void) {
  const load = (uid: string): Conv => {
    const r = svc.db.prepare("SELECT messages, state FROM genie_conv WHERE user_id=?").get(uid) as any;
    return r ? { messages: JSON.parse(r.messages), gate: JSON.parse(r.state) } : { messages: [], gate: newGate() };
  };
  const save = (uid: string, c: Conv) =>
    svc.db.prepare("INSERT INTO genie_conv VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET messages=excluded.messages,state=excluded.state,updated_at=excluded.updated_at")
      .run(uid, JSON.stringify(trimHistory(c.messages)), JSON.stringify(c.gate), Date.now());
  const busy = new Set<string>();

  app.get("/api/genie/status", (_req, res) => res.json({ llm_configured: !!config.llm.apiKey, model: config.llm.model }));

  app.get("/api/genie/history", auth, (req, res) => {
    const c = load(req.user!.id);
    res.json({ messages: c.messages.filter((m) => m.role === "user" || (m.role === "assistant" && m.content)).map((m) => ({ role: m.role, content: m.content })) });
  });
  app.delete("/api/genie/history", auth, (req, res) => { svc.db.prepare("DELETE FROM genie_conv WHERE user_id=?").run(req.user!.id); res.json({ ok: true }); });

  app.post("/api/genie/chat", auth, async (req, res) => {
    const user = req.user!;
    const text = String(req.body?.message ?? "").trim().slice(0, 2000);
    if (!text) return void res.status(400).json({ error: { code: "INVALID_INPUT", message: "message required" } });
    if (!config.llm.apiKey) return void res.status(503).json({ error: { code: "LLM_NOT_CONFIGURED", message: "Genie needs LLM_API_KEY on the server" } });
    if (busy.has(user.id)) return void res.status(409).json({ error: { code: "BUSY", message: "Genie is still answering your previous message" } });
    busy.add(user.id);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" }).flushHeaders();
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const conv = load(user.id);
    const emit = (e: AgentEvent) => {
      send(e.type, e);
      if (e.type === "tool_result") send("cart", svc.viewCart(user.id)); // live cart panel
    };
    try {
      await runTurn({
        mcpUrl: `http://127.0.0.1:${config.port}/mcp`, token: String(req.header("authorization")).replace(/^Bearer\s+/i, ""),
        user: svc.getUser(user.id), usual: svc.usualOrders(user.id), history: conv.messages, gate: conv.gate, emit, signal: ac.signal,
      }, text);
    } catch (e: any) {
      console.error("[genie]", e);
      send("error", { message: ac.signal.aborted ? "cancelled" : "Genie hit a problem talking to the model. Please try again." });
    } finally { save(user.id, conv); busy.delete(user.id); res.end(); }
  });
}
