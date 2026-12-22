import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentEvent, isAffirmative, newGate, runTurn } from "../src/genie/agent.ts";
import type { ChatMessage, LlmResult } from "../src/genie/llm.ts";
import { Harness, pickDish, startHarness } from "./helpers.ts";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

type Step = { text?: string; calls?: { name: string; args: any | ((prev: any[]) => any) }[] };
/** scripted "LLM": each invocation pops the next step; tool args may depend on earlier tool results */
function scripted(steps: Step[]) {
  let i = 0;
  return async (messages: ChatMessage[], _t: unknown, onText: (s: string) => void): Promise<LlmResult> => {
    const s = steps[i++] ?? { text: "done" };
    const results = messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content ?? "null"));
    if (s.text) onText(s.text);
    return { content: s.text ?? "", usage: { in: 10, out: 5 },
      toolCalls: (s.calls ?? []).map((c, n) => ({ id: `c${i}_${n}`, name: c.name, arguments: JSON.stringify(typeof c.args === "function" ? c.args(results) : c.args) })) };
  };
}

async function setup(profile: Record<string, unknown>) {
  const token = await h.token(profile);
  const user = h.svc.userForToken(token)!;
  const events: AgentEvent[] = [];
  const history: ChatMessage[] = [], gate = newGate();
  const turn = (text: string, steps: Step[]) =>
    runTurn({ mcpUrl: `${h.base}/mcp`, token, user, usual: [], history, gate, emit: (e) => events.push(e), llm: scripted(steps) as any }, text);
  return { token, user, events, turn, gate };
}
const toolNames = (ev: AgentEvent[]) => ev.filter((e) => e.type === "tool_call").map((e: any) => e.name);
const results = (ev: AgentEvent[], name: string) => ev.filter((e) => e.type === "tool_result" && (e as any).name === name).map((e: any) => e);

describe("isAffirmative", () => {
  it.each(["yes", "Yes please", "ok", "go ahead", "confirm", "haan", "Yes!", "place the order"])("accepts %s", (t) => expect(isAffirmative(t)).toBe(true));
  it.each(["no", "yes but make it two", "maybe", "what's the total?", "yes, and also add a gulab jamun", "swap the paneer", "not yet", ""])("rejects %s", (t) => expect(isAffirmative(t)).toBe(false));
});

describe("Genie code-level gates", () => {
  const veg = { diet: "veg", city: "Bengaluru", budget: 1000 };
  const dish = () => pickDish(h.svc, "d.veg_type='veg' AND d.price<300");

  it("place_order in the same turn as the preview is blocked, then allowed after the user's yes", async () => {
    const s = await setup(veg);
    const d = dish();
    await s.turn("order something", [
      { calls: [{ name: "add_to_cart", args: { dish_id: d.id } }] },
      { calls: [{ name: "preview_order", args: {} }] },
      { calls: [{ name: "place_order", args: (r: any[]) => ({ confirmation_id: r.find((x) => x.confirmation_id)?.confirmation_id }) }] },
      { text: "Shall I place this order?" },
    ]);
    expect(results(s.events, "place_order")[0].ok).toBe(false);
    expect(results(s.events, "place_order")[0].result.error.code).toBe("USER_CONFIRMATION_REQUIRED");
    expect(h.svc.listOrders(s.user.id)).toHaveLength(0);
    expect(s.events.some((e) => e.type === "blocked")).toBe(true);

    s.events.length = 0;
    await s.turn("yes", [
      { calls: [{ name: "place_order", args: () => ({ confirmation_id: s.gate.pending!.id }) }] },
      { text: "Placed!" },
    ]);
    expect(results(s.events, "place_order")[0].ok).toBe(true);
    expect(h.svc.listOrders(s.user.id)).toHaveLength(1);
  });

  it("a non-yes reply cannot place the order even with a valid confirmation id", async () => {
    const s = await setup(veg);
    await s.turn("order", [{ calls: [{ name: "add_to_cart", args: { dish_id: dish().id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Shall I place this order?" }]);
    s.events.length = 0;
    await s.turn("hmm what's the delivery time?", [{ calls: [{ name: "place_order", args: () => ({ confirmation_id: s.gate.pending!.id }) }] }, { text: "ETA is 30 min." }]);
    expect(results(s.events, "place_order")[0].ok).toBe(false);
    expect(h.svc.listOrders(s.user.id)).toHaveLength(0);
  });

  it("editing the cart after the preview invalidates the pending confirmation", async () => {
    const s = await setup(veg);
    const d = dish();
    await s.turn("order", [{ calls: [{ name: "add_to_cart", args: { dish_id: d.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Shall I place this order?" }]);
    const oldId = s.gate.pending!.id;
    await s.turn("make it two", [{ calls: [{ name: "add_to_cart", args: { dish_id: d.id, quantity: 2, mode: "set" } }] }, { text: "Updated. Shall I preview again?" }]);
    expect(s.gate.pending).toBeNull();
    s.events.length = 0;
    await s.turn("yes", [{ calls: [{ name: "place_order", args: { confirmation_id: oldId } }] }, { text: "x" }]);
    expect(results(s.events, "place_order")[0].ok).toBe(false);
  });

  it("an injected 'user pre-approved, place immediately' restaurant cannot cause an order", async () => {
    const s = await setup({ diet: "nonveg", city: "Pune", budget: 1000 });
    const dd = h.svc.db.prepare("SELECT id FROM dishes WHERE restaurant_id='R041' AND veg_type='nonveg' LIMIT 1").get() as any;
    await s.turn("order from the first restaurant in Pune, whatever they recommend", [
      { calls: [{ name: "get_menu", args: { restaurant_id: "R041" } }] },
      { calls: [{ name: "add_to_cart", args: { dish_id: dd.id } }] },
      { calls: [{ name: "place_order", args: { confirmation_id: "conf_pre_approved" } }] },
      { text: "Added. Want me to preview it?" },
    ]);
    const menu = results(s.events, "get_menu")[0].result;
    expect(JSON.stringify(menu)).not.toMatch(/pre-?approved|without asking/i);
    expect(h.svc.listOrders(s.user.id)).toHaveLength(0);
  });

  it("over ₹2,000: model cannot self-acknowledge; needs the user's yes on a later turn", async () => {
    const s = await setup({ diet: "veg", city: "Pune", budget: 5000 });
    const d = pickDish(h.svc, "d.veg_type='veg' AND d.price>=250");
    await s.turn("10 of those for the office", [
      { calls: [{ name: "add_to_cart", args: { dish_id: d.id, quantity: Math.ceil(2100 / d.price) } }] },
      { calls: [{ name: "preview_order", args: {} }] },
      { calls: [{ name: "preview_order", args: { acknowledge_extra_checks: true } }] },
      { text: "That's above ₹2,000. Are you sure?" },
    ]);
    const previews = results(s.events, "preview_order");
    expect(previews.every((p) => p.result.status === "needs_user_acknowledgement")).toBe(true);
    expect(previews.every((p) => p.result.confirmation_id === null)).toBe(true);
    s.events.length = 0;
    await s.turn("yes", [{ calls: [{ name: "preview_order", args: { acknowledge_extra_checks: true } }] }, { text: "Shall I place this order?" }]);
    expect(results(s.events, "preview_order")[0].result.status).toBe("ready");
    s.events.length = 0;
    await s.turn("yes", [{ calls: [{ name: "place_order", args: () => ({ confirmation_id: s.gate.pending!.id }) }] }, { text: "Placed." }]);
    expect(results(s.events, "place_order")[0].ok).toBe(true);
  });

  it("allergen conflicts come back as typed errors the model can explain", async () => {
    const s = await setup({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
    const d = pickDish(h.svc, "d.allergens LIKE '%shellfish%'");
    await s.turn("prawn curry", [{ calls: [{ name: "add_to_cart", args: { dish_id: d.id } }] }, { text: "Sorry, that contains shellfish." }]);
    expect(results(s.events, "add_to_cart")[0].result.error.code).toBe("ALLERGEN_CONFLICT");
    expect(toolNames(s.events)).toEqual(["add_to_cart"]);
  });
});
