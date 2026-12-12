// Local HTTP service for the plugin's own Magpie window page. Magpie's
// plugin-page frame cannot call the host or fetch the network, so its page
// redirects here; this document serves the chart and runs the two channel
// operations. Nothing listens outside the machine, writes usage.jsonl or
// exposes a proxy credential.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROVIDER } from "./models.mjs";
import { syncProxyAccounts } from "./magpie-proxies.mjs";
import { buildDoctorReport, formatDoctorReport } from "./doctor.mjs";
import { channelTokenStats, refreshTokenPanelData } from "./usage-stats.mjs";

const DEFAULT_PORT = 34897;
const moduleDir = typeof import.meta.dir === "string" ? import.meta.dir : dirname(fileURLToPath(import.meta.url));

// The host loads the plugin once, but a host can answer many hooks. Keep one
// listener per host process; a host restart ends it with the process.
const state = (globalThis.__zenFreePageService ??= { server: null, port: 0, started: false });

function headers() {
  return {
    // A page's service is shown inside Magpie's window. `*` alone does not
    // cover wails:// on macOS/Linux, so name that scheme too.
    "content-security-policy": "frame-ancestors 'self' * wails:",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  };
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...headers(),
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Unlike Magpie's plugin-page frame, the dashboard is served by our own
// service and may call its JSON API with fetch. Keep frame-ancestors open to
// the window that embedded the page, including wails:// on macOS/Linux.
function dashboardHeaders() {
  return {
    ...headers(),
    "content-security-policy": [
      "frame-ancestors 'self' * wails:",
      "default-src * data:",
      "script-src * 'unsafe-inline'",
      "style-src * 'unsafe-inline'",
      "connect-src *",
      "img-src * data:",
    ].join("; "),
  };
}

function text(res, status, value) {
  const body = String(value);
  res.writeHead(status, {
    ...headers(),
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function portOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65_536 ? n : DEFAULT_PORT;
}

export function pageServicePort(options = {}) {
  return portOf(options?.port ?? DEFAULT_PORT);
}

export function startZenPageService({ magpieDir, input, options = {} }) {
  if (state.started) return state.port;
  const port = pageServicePort(options);
  const currentSlot =
    typeof input?.magpie?.account === "function" ? input.magpie.account(PROVIDER) : "";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers());
      return void res.end();
    }
    try {
      if (url.pathname === "/") {
        const body = readFileSync(join(moduleDir, "zen-dashboard.html"), "utf8");
        res.writeHead(200, { ...dashboardHeaders(), "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (url.pathname === "/zen-dashboard.js") {
        const body = readFileSync(join(moduleDir, "zen-dashboard.js"), "utf8");
        res.writeHead(200, { ...dashboardHeaders(), "content-type": "text/javascript; charset=utf-8", "content-length": Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (url.pathname === "/api/ping") return json(res, 200, { ok: true });
      if (url.pathname === "/api/usage" && req.method === "GET") {
        refreshTokenPanelData(magpieDir, { provider: PROVIDER });
        const stats = channelTokenStats(magpieDir, { provider: PROVIDER });
        return json(res, 200, stats ?? { day: "", total: 0, hours: new Array(24).fill(0), accounts: 0 });
      }
      if (url.pathname === "/api/doctor" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return text(res, 200, formatDoctorReport(buildDoctorReport(magpieDir), lang));
      }
      if (url.pathname === "/api/sync" && req.method === "POST") {
        const synced = await syncProxyAccounts({
          magpieDir,
          client: input?.client,
          isMagpieHost: true,
          currentSlot,
          scope: "all",
          returnPrimary: false,
          pluginProviderId: PROVIDER,
        });
        const result = !synced.ok
          ? { ok: false, error: synced.error }
          : {
              ok: true,
              added: synced.added,
              total: synced.total,
              message:
                synced.added > 0
                  ? `已新增 ${synced.added} 个代理账号，共 ${synced.total} 个代理已绑定。`
                  : `全部 ${synced.total} 个 Magpie 代理账号均已同步绑定。`,
            };
        return json(res, 200, result);
      }
      return json(res, 404, { error: "not found" });
    } catch (error) {
      return json(res, 500, { error: String(error?.message || error) });
    }
  });
  server.on("error", (error) => {
    state.started = false;
    globalThis.__zenFreePageServiceError = String(error?.message || error);
  });
  server.listen(port, "127.0.0.1", () => {
    state.port = server.address()?.port ?? port;
    state.started = true;
  });
  state.server = server;
  state.port = port;
  state.started = true;
  return port;
}
