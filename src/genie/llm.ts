import { config } from "../config.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
export interface ToolDef { type: "function"; function: { name: string; description?: string; parameters: unknown } }
export interface LlmResult { content: string; toolCalls: { id: string; name: string; arguments: string }[]; usage: { in: number; out: number } }

/** Streaming call to any OpenAI-compatible /chat/completions endpoint with tool calling. */
export async function chatStream(messages: ChatMessage[], tools: ToolDef[], onText: (t: string) => void, signal?: AbortSignal): Promise<LlmResult> {
  const { baseUrl, apiKey, model } = config.llm;
  if (!apiKey) throw new Error("LLM_API_KEY is not set (see .env.example)");
  let attempt = 0;
  for (;;) {
    const body: any = { model, messages, tools, tool_choice: "auto", temperature: 0.2, stream: true, stream_options: { include_usage: true } };
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      if ((res.status === 429 || res.status >= 500) && attempt < 8) {
        // Wait as long as the provider asks; otherwise back off 1s, 2s, 4s...
        const seconds = Number(res.headers.get("retry-after")) || Number(txt.match(/try again in ([\d.]+)s/)?.[1]) || 2 ** attempt;
        attempt++;
        await new Promise((r) => setTimeout(r, Math.min(seconds + 1, 60) * 1000));
        continue;
      }
      throw new Error(`LLM ${res.status}: ${txt.slice(0, 300)}`);
    }
    return await readStream(res, onText);
  }
}

async function readStream(res: Response, onText: (t: string) => void): Promise<LlmResult> {
  const out: LlmResult = { content: "", toolCalls: [], usage: { in: 0, out: 0 } };
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let j: any; try { j = JSON.parse(data); } catch { continue; }
      if (j.usage) out.usage = { in: j.usage.prompt_tokens ?? 0, out: j.usage.completion_tokens ?? 0 };
      const d = j.choices?.[0]?.delta;
      if (!d) continue;
      if (d.content) { out.content += d.content; onText(d.content); }
      for (const tc of d.tool_calls ?? []) {
        const c = calls.get(tc.index ?? 0) ?? { id: "", name: "", arguments: "" };
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.arguments += tc.function.arguments;
        calls.set(tc.index ?? 0, c);
      }
    }
  }
  out.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c], n) => ({ ...c, id: c.id || `call_${Date.now()}_${n}` }));
  return out;
}

export const llmCostUsd = (u: { in: number; out: number }) => (u.in * config.llm.priceInPerM + u.out * config.llm.priceOutPerM) / 1e6;
