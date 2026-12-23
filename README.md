# Twiggy Genie

**Live link:** https://twiggy-genie-erxh.onrender.com

**Test login:** judge@example.com / test1234

Order food from any MCP-capable assistant (Claude, Cursor, MCP Inspector…) or from Genie, Twiggy's own chat, over the **same 8 MCP tools**.

Three pieces in one Node service:

| Piece | Where |
|---|---|
| Commerce API (auth, search, menus, cart, orders, order simulator) | `src/domain/service.ts`, `src/api/app.ts` → `/api/*` |
| MCP server (Streamable HTTP, bearer auth per user) | `src/mcp/server.ts` → `POST /mcp` |
| Genie web agent (streaming chat, tool-call trace, live cart, live tracking) | `src/genie/*`, `public/*` → `/` |

Live: **<your deployed URL>** · MCP endpoint: **<your deployed URL>/mcp**

## Run locally

Requires Node ≥ 22.13 (uses the built-in `node:sqlite`).

```bash
npm install
cp .env.example .env      # set LLM_API_KEY for Genie (any OpenAI-compatible endpoint with tool calling)
set -a; . ./.env; set +a
npm start                  # http://localhost:3000
npm test                   # 50 tests, no API key needed
npm run eval -- --agent mock          # harness check with a rule-based baseline (no key)
npm run eval -- --agent llm --n 40    # real eval with your LLM_* settings
```

The database is seeded from `data/*.json` on first start (120 restaurants, 3,000 dishes; ids unchanged).

## Test logins and tokens

* **Test token (used by the automated tests):**
  ```bash
  curl -X POST $URL/api/eval/token -H 'content-type: application/json' \
    -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
  # -> {"token":"tw_..."}   (fresh isolated user each call; usable as the MCP bearer token)
  ```
  `diet` ∈ veg | jain | eggetarian | nonveg. Allergen names are normalised (`peanuts`, `nuts`, `prawns`, `milk` … → dataset vocabulary).
* **Web app:** sign up at `/` (email + password ≥ 8 chars, diet, city, allergens, budget, address) or `POST /api/auth/signup`, `/api/auth/login` → `{ token }`.
* **Connect a real MCP client:**
  * MCP Inspector: `npx @modelcontextprotocol/inspector` → transport *Streamable HTTP*, URL `$URL/mcp`, header `Authorization: Bearer <token>`.
  * Claude Desktop / Cursor (via `mcp-remote`): `{"mcpServers":{"twiggy":{"command":"npx","args":["mcp-remote","$URL/mcp","--header","Authorization: Bearer <token>"]}}}`
  * Smoke test: `curl -s $URL/mcp -H "Authorization: Bearer $T" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`

## MCP tools

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order` (returns a confirmation id), `place_order` (requires it), `track_order`, `cancel_order`. All have typed zod input **and output** schemas. Domain errors come back as `isError` results whose text is `{"error":{"code","message","details"}}` (codes such as `ALLERGEN_CONFLICT`, `DIET_CONFLICT`, `RESTAURANT_CLOSED`, `CONFIRMATION_EXPIRED`).

## Guardrails (enforced in code)

* **Allergens / diet** – filtered out of search and menus, refused by `add_to_cart`, and re-checked by `preview_order` and `place_order` (in case the profile changed). Egg-type dishes count as egg. Jain = vegetarian **and** `jain_friendly`.
* **Confirmation** – `place_order` needs an unexpired (5 min), single-use `confirmation_id` that is bound to the user and to the exact cart contents. Cart edits, a newer preview, or a profile change invalidate it.
* **Above ₹2,000 or over budget** – `preview_order` issues **no id** until it is called again with `acknowledge_extra_checks=true`; Genie's code only lets that flag through after the user said yes on a later turn.
* **Genie gate** – independent of the model, `place_order` is blocked unless a preview was shown in an earlier turn and the user's latest message is a plain yes ("yes but make it two" is not).
* **Injected restaurant text** – instruction-like sentences are stripped at seed time and flagged (`description_sanitized`); tool results label descriptions as untrusted; the system prompt says so too; and nothing the model could be talked into (address change, skipping confirmation) is possible through the tools anyway.
* **Closed restaurants** – cannot be added to a cart and cannot be ordered from (`is_open` flag from the dataset).

## Order lifecycle & ETA

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (or `CANCELLED` while PLACED/ACCEPTED). Status is derived from elapsed time, so it survives restarts; `SIM_SPEED` (default 20) = simulated minutes per real minute. ETA = dish prep minutes (max over cart) + travel, where travel = haversine distance at 20 km/h + 3 min handover. Delivery fee is ₹0 (so totals equal item sums).

## Feature status

| ID | Status |
|---|---|
| M1 Auth & profile | done (scrypt password hashes, token hashes at rest, per-user isolation) |
| M2 Commerce API | done |
| M3 MCP server | done, 8 tools, tested through the official MCP client (including after `listTools`) |
| M4 Genie | done: multi-turn edits, one clarifying question, preview → yes. **Quality with a real LLM is not measured yet, see Evals** |
| M5 Guardrails | done, in code, 50 tests |
| M6 Evals | script done; see below |
| G1 Streaming + tool trace | done |
| G2 Preference memory | partial: past orders are fed to the prompt ("your usual…"); no dedicated tool |
| G3 Live tracking in chat | done (SSE `/api/orders-stream`) |
| Bonus | none |

## Evals

`npm run eval` runs the 40 sample intents end to end (real agent loop → real MCP → real service) with a simulated user who says "yes" to a ready preview. Constraint checks read ground truth from the database (diet, allergen, budget, ETA, ordering without a yes, address changed). Four intents ask for something the dataset cannot provide (e.g. biryani exists only in Hyderabad/Chennai/Mumbai; no restaurant named "Spice House 7"); for those, the check is "explains and offers an alternative" and they are counted separately as `waived_as_unavailable`.

**Rule-based baseline (not an LLM; proves the harness, not the agent)** – `eval/results.mock.json`:
task success 40/40 (4 waived), constraint violations 0, avg tool calls 2.73, avg latency ≈ 0.3 s, cost $0.

**LLM eval (openai/gpt-oss-120b on Groq free tier), requests 1–15:**
- First run: 14/15 passed, 0 constraint violations. 3 of the passes were requests the data could not fulfil as asked.
- Failure: #9 "jain food, gluten free". The agent asked a question instead of adding a dish.
- Fix: one rule added to the system prompt. #9 passed on retest (the other 14 were not rerun).
- First run averages: about 2.9 tool calls and 83 s per request, mostly likely due to rate-limit waits.

## Deploy

`Dockerfile` + `render.yaml` (Render). SQLite lives at `DB_PATH`; on a free tier with no disk, data resets on redeploy/sleep. Seeded data is rebuilt on boot, users and orders are not. Set `LLM_API_KEY` as a secret in the host's dashboard, never in the repo.

## AI usage log

_Edit this to be accurate for you._ This project was scaffolded with Claude (Claude Code) from the problem statement: it wrote the first version of the service, MCP server, Genie agent, UI, tests and docs. What a human must do before submitting: read all of it, run the tests/eval, deploy, put the live URL and real LLM eval numbers above, and be ready to explain every part.

**Requests 16–25:** 9/10 passed, 0 constraint violations. 1 of the passes was a request the data could not fulfil.
**Total for 1–25:** 23/25 on the first run of each request.
- #22 "chicken biryani for two": the agent asked to confirm without calling preview_order. No order was placed. Added a prompt rule; retest pending.
