import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.ts";
import { Twiggy } from "../src/domain/service.ts";
import { createApp, installStaticAndErrors } from "../src/api/app.ts";

export interface Harness { svc: Twiggy; base: string; clock: { t: number }; close(): Promise<void>;
  token(profile: Record<string, unknown>): Promise<string>; mcp(token: string): Promise<McpTool> }
export interface McpTool { call(name: string, args?: Record<string, unknown>): Promise<{ ok: boolean; data: any }>; list(): Promise<string[]>; close(): Promise<void> }

export async function startHarness(): Promise<Harness> {
  const clock = { t: 1_800_000_000_000 };
  const svc = new Twiggy(openDb(":memory:"), () => clock.t);
  const { app } = createApp(svc);
  installStaticAndErrors(app);
  const server = await new Promise<import("node:http").Server>((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = async (profile: Record<string, unknown>) => {
    const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
    return (await r.json() as any).token as string;
  };
  const mcp = async (tok: string): Promise<McpTool> => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
    await client.listTools(); // like every real client: caches outputSchemas, so structuredContent is validated client-side
    return {
      async call(name, args = {}) {
        const r: any = await client.callTool({ name, arguments: args });
        if (r.structuredContent) return { ok: !r.isError, data: r.structuredContent };
        const text = r.content?.[0]?.text ?? "null";
        try { return { ok: !r.isError, data: JSON.parse(text) }; }
        catch { return { ok: false, data: { error: { code: "SCHEMA_VALIDATION", message: text } } }; } // SDK input-validation errors are plain text
      },
      async list() { return (await client.listTools()).tools.map((t) => t.name); },
      close: () => client.close(),
    };
  };
  return { svc, base, clock, token, mcp, close: () => new Promise((r) => server.close(() => r())) };
}

/** first dish row matching a SQL predicate in an open restaurant (test data picker) */
export function pickDish(svc: Twiggy, where: string, params: any[] = []): any {
  const r = svc.db.prepare(`SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND ${where} ORDER BY d.id LIMIT 1`).get(...params);
  if (!r) throw new Error("no dish for " + where);
  return r;
}
