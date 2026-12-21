import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { Twiggy } from "./domain/service.ts";
import { createApp, installStaticAndErrors } from "./api/app.ts";
import { mountGenie } from "./genie/routes.ts";

const svc = new Twiggy(openDb());
const { app, auth } = createApp(svc);
mountGenie(app, svc, auth);
installStaticAndErrors(app);

setInterval(() => { try { svc.tickActiveOrders(); } catch (e) { console.error("[sim]", e); } }, 2000).unref();
app.listen(config.port, () => console.log(`Twiggy listening on :${config.port}  (REST /api, MCP /mcp, Genie /)`));
