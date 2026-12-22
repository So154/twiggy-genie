const $ = (s) => document.querySelector(s);
const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: (k) => { try { localStorage.removeItem(k); } catch {} } };
let token = store.get("tw_token"), user = null, mode = "login", busy = false, orderAbort = null;
const orders = new Map();

const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error?.message || `HTTP ${r.status}`), { status: r.status, code: j?.error?.code });
  return j;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/^\s*[-•]\s+/gm, "• ");
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");

// ── auth ──
$("#allergens").innerHTML = ALLERGENS.map((a) => `<label><input type="checkbox" value="${a}">${a.replace("_", " ")}</label>`).join("");
document.querySelectorAll(".tabs button").forEach((b) => b.onclick = () => {
  mode = b.dataset.tab;
  document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("on", x === b));
  $("#signupFields").hidden = mode !== "signup"; $("#authBtn").textContent = mode === "signup" ? "Create account" : "Log in"; $("#authErr").textContent = "";
});
$("#authForm").onsubmit = async (e) => {
  e.preventDefault(); const f = new FormData(e.target); $("#authErr").textContent = "";
  try {
    const body = { email: f.get("email"), password: f.get("password") };
    if (mode === "signup") Object.assign(body, { diet: f.get("diet"), city: f.get("city"), budget: Number(f.get("budget")) || 500, address: f.get("address") || undefined,
      allergens: [...document.querySelectorAll("#allergens input:checked")].map((i) => i.value) });
    const r = await api(`/api/auth/${mode}`, { method: "POST", body: JSON.stringify(body) });
    token = r.token; store.set("tw_token", token); await enter();
  } catch (err) { $("#authErr").textContent = err.message; }
};
$("#logout").onclick = () => { store.del("tw_token"); token = null; location.reload(); };

async function loadCities() {
  const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
  for (const id of ["#citySel", "#citySel2"]) $(id).innerHTML = cities.map((c) => `<option>${c}</option>`).join("");
}

async function enter() {
  try { user = await api("/api/me"); } catch { store.del("tw_token"); token = null; return; }
  $("#auth").hidden = true; $("#app").hidden = false; $("#who").hidden = false; $("#whoText").textContent = user.email?.includes("@eval.") ? "test user" : user.email;
  renderProfile();
  const st = await api("/api/genie/status").catch(() => ({}));
  if (!st.llm_configured) { $("#banner").hidden = false; $("#banner").textContent = "Genie's language model isn't configured on this server (LLM_API_KEY). The MCP server and API still work."; }
  const hist = await api("/api/genie/history").catch(() => ({ messages: [] }));
  $("#log").innerHTML = "";
  if (!hist.messages.length) greet(); else hist.messages.forEach((m) => bubble(m.role === "user" ? "user" : "bot", m.content));
  refreshCart(); refreshOrders(); watchOrders(); suggest();
}
function greet() {
  bubble("bot", `Hi! I'm Genie. Tell me what you're craving and any limits (budget, time, spice). I know you're **${user.diet}**${user.allergens.length ? " and avoid **" + user.allergens.join(", ") + "**" : ""} in ${user.city}, and I'll keep to that.`);
}
function renderProfile() {
  $("#profile").innerHTML = `${esc(user.diet)} · ${esc(user.city)} · budget ${inr(user.budget)}<br>Allergens: ${user.allergens.length ? esc(user.allergens.join(", ")) : "none"}<br>Deliver to: ${esc(user.address)}`;
  const f = $("#profileForm"); f.diet.value = user.diet; f.city.value = user.city; f.allergens.value = user.allergens.join(", "); f.budget.value = user.budget; f.address.value = user.address;
}
$("#profileForm").onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  try {
    user = await api("/api/me", { method: "PUT", body: JSON.stringify({ diet: f.diet.value, city: f.city.value, budget: Number(f.budget.value), address: f.address.value,
      allergens: f.allergens.value.split(",").map((s) => s.trim()).filter(Boolean) }) });
    renderProfile(); refreshCart();
  } catch (err) { alert(err.message); }
};
$("#reset").onclick = async () => { await api("/api/genie/history", { method: "DELETE" }); $("#log").innerHTML = ""; greet(); suggest(); };

// ── chat ──
function bubble(who, text) { const d = document.createElement("div"); d.className = `msg ${who}`; d.innerHTML = who === "bot" ? md(text) : esc(text); $("#log").append(d); scroll(); return d; }
const scroll = () => { const l = $("#log"); l.scrollTop = l.scrollHeight; };
function suggest(items) {
  const s = items || ["Order something spicy under ₹300 that arrives in 30 minutes", "Something light for lunch", "Track my order"];
  $("#chips").innerHTML = ""; s.forEach((t) => { const b = document.createElement("button"); b.textContent = t; if (/^yes/i.test(t)) b.className = "yes"; b.onclick = () => send(t); $("#chips").append(b); });
}
$("#composer").onsubmit = (e) => { e.preventDefault(); const t = $("#msg").value.trim(); if (t) { $("#msg").value = ""; send(t); } };

async function send(text) {
  if (busy) return; busy = true; $("#send").disabled = true; $("#chips").innerHTML = "";
  bubble("user", text);
  let cur = null, curText = "", trace = null; const calls = new Map(); let lastPreview = null, asked = false;
  const ensureTrace = () => { if (!trace) { trace = document.createElement("div"); trace.className = "trace"; $("#log").append(trace); } return trace; };
  try {
    const r = await fetch("/api/genie/chat", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: text }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j?.error?.message || `HTTP ${r.status}`); }
    await readSse(r, (ev, d) => {
      if (ev === "delta") { if (!cur) { cur = bubble("bot", ""); curText = ""; } curText += d.text; cur.innerHTML = md(curText); scroll(); }
      else if (ev === "tool_call") { cur = null; trace = trace || ensureTrace(); const el = document.createElement("details"); el.className = "tc run";
        el.innerHTML = `<summary><span class="name">${esc(d.name)}</span><span class="args">${esc(JSON.stringify(d.args))}</span><span class="st">running…</span></summary><pre></pre>`; trace.append(el); calls.set(d.id, el); scroll(); }
      else if (ev === "tool_result") { const el = calls.get(d.id); if (el) { el.className = `tc ${d.ok ? "ok" : "fail"}`; el.querySelector(".st").textContent = `${d.ok ? "ok" : "error"} · ${d.ms}ms`; el.querySelector("pre").textContent = JSON.stringify(d.result, null, 2).slice(0, 4000); }
        if (d.name === "preview_order" && d.ok) lastPreview = d.result; trace = null; cur = null; }
      else if (ev === "blocked") { const b = document.createElement("div"); b.className = "blocked"; b.textContent = "🛡 Guardrail: " + d.reason; $("#log").append(b); scroll(); }
      else if (ev === "cart") renderCart(d);
      else if (ev === "error") bubble("bot", "⚠️ " + d.message);
    });
  } catch (err) { bubble("bot", "⚠️ " + err.message); }
  finally {
    busy = false; $("#send").disabled = false; refreshOrders();
    if (lastPreview && lastPreview.status === "ready") suggest(["Yes, place the order", "Change something", "Cancel"]);
    else if (lastPreview && lastPreview.status === "needs_user_acknowledgement") suggest(["Yes, I'm sure", "No, let me change it"]);
    else suggest(["Track my order", "Show my cart"]);
    $("#msg").focus();
  }
}
async function readSse(res, on) {
  const rd = res.body.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2); let ev = "message", data = "";
      for (const l of block.split("\n")) { if (l.startsWith("event:")) ev = l.slice(6).trim(); else if (l.startsWith("data:")) data += l.slice(5).trim(); }
      if (data) { try { on(ev, JSON.parse(data)); } catch {} }
    }
  }
}

// ── cart panel ──
async function refreshCart() { try { renderCart(await api("/api/cart")); } catch {} }
function renderCart(c) {
  $("#cartCount").textContent = c.items.reduce((s, i) => s + i.quantity, 0);
  if (c.empty) { $("#cart").innerHTML = '<p class="muted">Empty. Ask Genie for something tasty.</p>'; return; }
  $("#cart").innerHTML = `<div class="rest">${esc(c.restaurant.name)}${c.restaurant.is_open ? "" : " (closed)"}</div>` +
    c.items.map((i) => `<div class="line"><span>${i.quantity} × ${esc(i.name)}<small>${i.veg_type} · spice ${i.spice_level}${i.allergens.length ? " · " + esc(i.allergens.join(", ")) : ""}</small></span><span>${inr(i.line_total)}</span></div>`).join("") +
    `<div class="total"><span>Total</span><span>${inr(c.total)}</span></div><div class="muted">ETA about ${c.eta_minutes} min</div>` +
    c.warnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join("");
}

// ── orders (G3: live via SSE) ──
async function refreshOrders() { try { (await api("/api/orders")).forEach((o) => orders.set(o.order_id, o)); renderOrders(); } catch {} }
function renderOrders() {
  const list = [...orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 5);
  if (!list.length) return;
  $("#orders").innerHTML = list.map((o) => {
    const cx = o.status === "CANCELLED", idx = STAGES.indexOf(o.status);
    return `<div class="order"><b>${esc(o.restaurant.name || o.restaurant.id)} · ${inr(o.total)}</b>
      <div class="steps ${cx ? "cx" : ""}">${STAGES.map((_, i) => `<span class="${cx || i <= idx ? "on" : ""}"></span>`).join("")}</div>
      <div class="st-label">${esc(o.status.replaceAll("_", " ").toLowerCase())}${["DELIVERED", "CANCELLED"].includes(o.status) ? "" : ` · ~${o.minutes_remaining} min left`}</div>
      ${o.can_cancel ? `<button class="link" data-cancel="${o.order_id}">Cancel order</button>` : ""}</div>`;
  }).join("");
  document.querySelectorAll("[data-cancel]").forEach((b) => b.onclick = async () => { try { const o = await api(`/api/orders/${b.dataset.cancel}/cancel`, { method: "POST" }); orders.set(o.order_id, o); renderOrders(); } catch (e) { alert(e.message); } });
}
async function watchOrders() {
  orderAbort?.abort(); orderAbort = new AbortController();
  try {
    const r = await fetch("/api/orders-stream", { headers: { authorization: `Bearer ${token}` }, signal: orderAbort.signal });
    await readSse(r, (ev, o) => {
      if (ev !== "order") return; const prev = orders.get(o.order_id); orders.set(o.order_id, o); renderOrders();
      if (!prev || prev.status !== o.status) { const b = document.createElement("div"); b.className = "blocked"; b.style.background = "var(--tool)"; b.style.color = "var(--ink)";
        b.textContent = `📦 Order from ${o.restaurant.name}: ${o.status.replaceAll("_", " ").toLowerCase()}`; $("#log").append(b); scroll(); }
    });
  } catch {}
  if (token && !orderAbort.signal.aborted) setTimeout(watchOrders, 3000);
}
setInterval(() => { if (token && orders.size) renderOrders(); }, 5000);

loadCities().then(() => { if (token) enter(); });
