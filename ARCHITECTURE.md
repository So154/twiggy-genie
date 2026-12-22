# Architecture

```
 Claude Desktop / Cursor / Inspector ──┐                    ┌── Genie web app (public/, vanilla JS)
                                       │ MCP, Streamable    │   SSE: delta | tool_call | tool_result | cart | blocked
                                       │ HTTP + Bearer      ▼
                                       ▼                 POST /api/genie/chat ──► Genie agent loop (src/genie/agent.ts)
                              ┌──────────────────┐         │  OpenAI-compatible LLM, streamed        │ uses the SAME tools
                              │  POST /mcp       │◄────────┼─────────────────────────────────────────┘ via an MCP client
                              │  src/mcp/server  │         │   (loopback to /mcp with the user's token)
                              └────────┬─────────┘         │   + code gates: yes-before-place, ack-above-₹2,000
                                       │ calls             │
                              ┌────────▼─────────┐   REST /api/* (same service)   GET /api/orders-stream (SSE)
                              │ Twiggy service   │◄───────────────────────────────────────────────┘
                              │ domain/service.ts│  rules.ts: diet, allergens, ETA, injection sanitiser
                              └────────┬─────────┘
                                       ▼
                              SQLite (node:sqlite): users, tokens, restaurants, dishes, cart_items,
                              confirmations, orders, order_events, genie_conv
```

One process, one deploy. The MCP tools are thin wrappers over `Twiggy` methods; the REST API calls the same methods, so there is one implementation of every rule.

## Data model

* `users(id, email, pw_hash, pw_salt, address, lat, lng, city, diet, allergens[json], budget)` – profile lives on the user; eval users have no password.
* `tokens(hash → user_id)` – bearer tokens stored as SHA-256; every request resolves to exactly one user, and every cart/order query is keyed by that user id.
* `restaurants`, `dishes` – seeded from the dataset with ids unchanged. `restaurants.description_clean` holds the sanitised text; the raw description is never served.
* `cart_items(user_id, dish_id, qty)` – single restaurant per cart (enforced in `add_to_cart`).
* `confirmations(id, user_id, cart_hash, total, expires_at, used_at, superseded)`.
* `orders(…, items[json snapshot], total, address snapshot, eta_minutes, status)` + `order_events(order_id, status, at)` for the timeline.
* `genie_conv(user_id, messages, state)` – chat history and the gate state, so a restart doesn't reopen a confirmation.

## Key decisions and trade-offs

**Why the confirmation id lives in code.** A prompt saying "ask before ordering" is a request; a model can be argued, injected or confused out of it. `place_order` therefore cannot succeed without an id that only `preview_order` mints, bound to the user and the exact cart, single-use, 5-minute expiry. That protects *every* MCP client, not only Genie. Genie adds a second gate that the model cannot influence: it also requires the preview to come from an earlier turn and the user's latest message to be a plain yes.

**Guardrails at the data layer, not the prompt.** Unsafe dishes are removed from search/menus, refused at `add_to_cart`, and re-validated at `preview_order` and `place_order` (profile changes in between). The model sees typed errors and can explain them but cannot bypass them. Fail-closed: an unknown diet blocks everything; unknown allergen names are kept verbatim.

**Over ₹2,000 / over budget.** Rather than a flag the model can set freely, `preview_order` returns `needs_user_acknowledgement` with no id. In Genie the acknowledgement flag is only forwarded after a user "yes" on a later turn. Over-budget uses `min(profile budget, budget stated in chat)`.

**Prompt injection.** Defence in depth: sanitise at ingest (instruction-like sentences dropped, row flagged), label as untrusted in the tool schema and system prompt, and keep the tools' blast radius small (no tool changes the address; ordering needs the id). Pattern lists are incomplete by nature; the last two layers are what actually hold.

**Errors are text-only.** Clients that have listed tools validate `structuredContent` against `outputSchema` even for `isError` results, so structured error bodies broke real clients. Errors are JSON in `content[0].text` and success results carry validated `structuredContent`. (Found by testing with the SDK client after `listTools`.)

**Stateless MCP transport.** A fresh server per request bound to the authenticated user: no session affinity, easy to scale and to reason about isolation. Cost: no server-initiated notifications over MCP (order updates use SSE on the REST side instead).

**Simulator is lazy, not timer-driven.** Status is computed from `now - placed_at`; a 2 s ticker only exists to push SSE events. Survives restarts, deterministic in tests (injectable clock).

**ETA.** prep + ceil(distance/20 km/h) + 3 min handover; the same function feeds search filtering, cart and order ETAs (an early bug used a rounded distance in one place; a test now asserts `eta = prep + travel`).

**SQLite via `node:sqlite`.** Zero infrastructure and synchronous transactions, so `place_order` is a single atomic `BEGIN IMMEDIATE` with a compare-and-set on `confirmations.used_at`. Trade-off: single instance, and on hosts without a persistent disk the DB resets on redeploy. Moving to Postgres means swapping `db.ts` and the prepared statements.

**LLM-agnostic.** Genie speaks the OpenAI chat-completions protocol with tools (Groq, OpenRouter, Gemini's compat endpoint, OpenAI).

## Known limits

* Restaurant open/closed uses the dataset's `is_open` flag, not the clock.
* Address is a city centroid unless the user supplies lat/lng; no geocoding.
* Preference memory is prompt-level only.
* Injection sanitiser is pattern-based.
* Eval numbers for a real LLM must be produced by running the eval with a key.
