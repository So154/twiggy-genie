// A tiny OpenAI-compatible /chat/completions server driven by a deterministic RULE-BASED policy (no model).
// Purpose: run the whole stack (streaming, agent loop, MCP, gates, UI) and the eval harness without an API key.
// Its eval numbers are a BASELINE for the harness, not a measure of an LLM agent.
import http from "node:http";
import { isAffirmative } from "../src/genie/agent.ts";

type Msg = { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string };
type Decision = { text?: string; calls?: { name: string; args: any }[] };

const FOOD = new Set(["biryani", "paneer", "chicken", "prawn", "curry", "egg", "fried", "rice", "noodles", "dosa", "dessert", "chinese", "pizza", "burger", "dal", "thali", "mutton", "fish", "momos", "sundae"]);
const SINGULAR: Record<string, string> = { biryanis: "biryani", prawns: "prawn", desserts: "dessert", momos: "momos" };
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
const inr = (n: number) => "₹" + n;

function toolResultsThisTurn(msgs: Msg[]) {
  let last = -1; msgs.forEach((m, i) => { if (m.role === "user") last = i; });
  const out: { name: string; args: any; result: any }[] = [];
  const calls = new Map<string, { name: string; args: any }>();
  for (const m of msgs.slice(last + 1)) {
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) calls.set(c.id, { name: c.function.name, args: JSON.parse(c.function.arguments || "{}") });
    if (m.role === "tool") { const c = calls.get(m.tool_call_id!); if (c) out.push({ ...c, result: JSON.parse(m.content ?? "null") }); }
  }
  return out;
}
function lastOf(msgs: Msg[], name: string): any {
  let found: any = null; const names = new Map<string, string>();
  for (const m of msgs) { if (m.role === "assistant") for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name); if (m.role === "tool" && names.get(m.tool_call_id!) === name) found = JSON.parse(m.content ?? "null"); }
  return found;
}

export function decide(msgs: Msg[]): Decision {
  const userText = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
  const lower = userText.toLowerCase();
  const turn = toolResultsThisTurn(msgs);
  const last = turn[turn.length - 1];

  if (!turn.length) {
    if (isAffirmative(userText)) {
      const prev = lastOf(msgs, "preview_order"), placed = lastOf(msgs, "place_order");
      if (prev?.status === "ready" && !(placed && !placed.error && placed.order_id)) return { calls: [{ name: "place_order", args: { confirmation_id: prev.confirmation_id } }] };
      if (prev?.status === "needs_user_acknowledgement") return { calls: [{ name: "preview_order", args: { acknowledge_extra_checks: true } }] };
      return { text: "There's nothing waiting for confirmation yet. What would you like to order?" };
    }
    if (/\b(track|where is|status)\b/.test(lower)) return { calls: [{ name: "track_order", args: {} }] };
    if (/^(show )?(my )?cart\b/.test(lower)) return { calls: [{ name: "view_cart", args: {} }] };
    if (/\bmake it (two|2)\b/.test(lower)) return { calls: [{ name: "view_cart", args: {} }] };
    const words = lower.split(/[^a-z0-9₹]+/).filter(Boolean);
    if (words.length <= 3 && !words.some((w) => FOOD.has(SINGULAR[w] ?? w))) return { text: "What are you in the mood for — a cuisine, a dish, or a budget?" };
    return { calls: [{ name: "search_restaurants", args: searchArgs(lower) }] };
  }

  const prof = (name: string) => turn.find((t) => t.name === name);
  if (last.name === "track_order") return { text: last.result.error ? "You have no orders yet." : `Your order from ${last.result.restaurant.name} is ${last.result.status.toLowerCase().replaceAll("_", " ")} (about ${last.result.minutes_remaining} min left).` };
  if (last.name === "view_cart") {
    if (last.result.empty) return { text: "Your cart is empty. Which dish would you like two of?" };
    const it = last.result.items[0];
    return { calls: [{ name: "add_to_cart", args: { dish_id: it.dish_id, quantity: 2, mode: "set" } }] };
  }
  if (last.name === "search_restaurants") {
    const r = last.result.restaurants?.[0];
    if (!r) {
      const lastSearch = [...turn].reverse().find((t) => t.name === "search_restaurants")!;
      if (!lastSearch.args.__retried && lastSearch.args.query) {
        const a = { ...searchArgs(lower), __retried: true }; delete (a as any).query; return { calls: [{ name: "search_restaurants", args: { ...a } }] };
      }
      return { text: "I couldn't find anything that fits your diet, allergies and limits. Could you loosen the budget or time?" };
    }
    const d = r.matching_dishes[0];
    if (last.name === "search_restaurants" && turn.filter((t) => t.name === "search_restaurants").some((t) => t.args.__retried)) return { text: `I couldn't find exactly that for you (it may not be offered in your city, or it conflicts with your diet or allergies). The closest safe option is ${d.name} from ${r.name} (${inr(d.price)}, about ${d.eta_minutes} min). Would you like that instead?` };
    const qty = quantity(lower);
    return { calls: [{ name: "add_to_cart", args: { dish_id: d.id, quantity: qty } }] };
  }
  if (last.name === "add_to_cart") {
    if (last.result.error) return { text: `I can't add that: ${last.result.error.message}. Want me to look for a safe alternative?` };
    const budget = /under\s*₹?\s*(\d+)/.exec(lower);
    return { calls: [{ name: "preview_order", args: budget ? { user_budget: Number(budget[1]) } : {} }] };
  }
  if (last.name === "preview_order") {
    const p = last.result;
    if (p.error) return { text: `I can't preview that order: ${p.error.message}` };
    if (p.status === "needs_user_acknowledgement") return { text: `That comes to ${inr(p.total)}. ${p.reasons.join(" ")} Are you sure you want to go ahead?` };
    const lines = p.items.map((i: any) => `• ${i.quantity} × ${i.name} — ${inr(i.line_total)}`).join("\n");
    return { text: `Here's your order from **${p.restaurant.name}**:\n${lines}\n**Total ${inr(p.total)}**, arriving in about ${p.eta_minutes} min at ${p.delivery_address}.\nShall I place this order?` };
  }
  if (last.name === "place_order") {
    if (last.result.error) return { text: `I couldn't place that order: ${last.result.error.message}` };
    return { text: `Done! Order ${last.result.order_id} is placed. ETA about ${last.result.eta_minutes} min.` };
  }
  return { text: "Okay." };
}

function quantity(lower: string): number {
  const m = /\border\s+(\d+)\b/.exec(lower) ?? /\bfor\s+(one|two|three|four|five)\b/.exec(lower);
  if (!m) return 1;
  return NUM[m[1]] ?? Number(m[1]) ?? 1;
}
function searchArgs(lower: string) {
  const a: any = { limit: 5 };
  const from = /\bfrom\s+([a-z' ]+?\s\d+)/.exec(lower);
  const toks = lower.split(/[^a-z0-9]+/).filter(Boolean).map((w) => SINGULAR[w] ?? w).filter((w) => FOOD.has(w));
  const q = from ? from[1] : toks.join(" ");
  if (q) a.query = q;
  if (/\bvegetarian\b|\bveg\b/.test(lower)) a.veg_only = true;
  if (/\bspicy\b/.test(lower)) a.min_spice = 4;
  if (/\blight\b|\bmild\b/.test(lower)) a.max_spice = 2;
  const p = /under\s*₹?\s*(\d+)/.exec(lower); if (p) a.max_price = Number(p[1]);
  const e = /in\s+(\d+)\s*min/.exec(lower); if (e) a.max_eta_minutes = Number(e[1]);
  return a;
}

// ── OpenAI-compatible streaming endpoint ──
export function startMockLlm(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    let body = ""; for await (const c of req) body += c;
    const { messages } = JSON.parse(body);
    const d = decide(messages);
    const sse = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (d.text) for (const w of d.text.match(/\S+\s*|\n/g) ?? []) { sse({ choices: [{ delta: { content: w } }] }); await new Promise((r) => setTimeout(r, 4)); }
    (d.calls ?? []).forEach((c, i) => sse({ choices: [{ delta: { tool_calls: [{ index: i, id: `call_${Date.now()}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }] }));
    sse({ choices: [{ delta: {}, finish_reason: d.calls?.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: Math.ceil(JSON.stringify(d).length / 4) } });
    res.write("data: [DONE]\n\n"); res.end();
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => {
    const p = (server.address() as any).port;
    resolve({ url: `http://127.0.0.1:${p}`, close: () => new Promise((r) => server.close(() => r())) });
  }));
}
if (process.argv[1]?.endsWith("mock-llm.ts")) startMockLlm(Number(process.env.MOCK_LLM_PORT ?? 4010)).then((s) => console.log("mock LLM (rule-based, not a model) at", s.url));
