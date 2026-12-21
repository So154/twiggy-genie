export const config = {
  port: Number(process.env.PORT ?? 3000),
  dbPath: process.env.DB_PATH ?? ".data/twiggy.db",
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`,
  simSpeed: Number(process.env.SIM_SPEED ?? 20),
  confirmationTtlMs: Number(process.env.CONFIRMATION_TTL_SECONDS ?? 300) * 1000,
  highValueThreshold: 2000,
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1",
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "llama-3.3-70b-versatile",
    priceInPerM: Number(process.env.LLM_PRICE_IN_PER_M ?? 0),
    priceOutPerM: Number(process.env.LLM_PRICE_OUT_PER_M ?? 0),
  },
};
