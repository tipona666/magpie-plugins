// Local HTTP service for the plugin's own Magpie window page. The page is
// sandboxed and cannot call the plugin host over RPC, so it asks this service
// on 127.0.0.1 for the same figures and operations the card actions used to
// offer. Nothing here listens outside the machine, writes usage.jsonl or
// exposes a proxy credential.
import { createServer } from "node:http";

import { PROVIDER } from "./models.mjs";
import { syncProxyAccounts } from "./magpie-proxies.mjs";
import { buildDoctorReport, formatDoctorReport } from "./doctor.mjs";
import { channelTokenStats, refreshTokenPanelData } from "./usage-stats.mjs";

const DEFAULT_PORT = 34897;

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

// A Magpie window page is sandboxed with connect-src 'none', but it may
// frame its own service. The framed document posts its answer back, which
// gives the page a way to ask for data and run the two channel operations
// without any fetch or direct network access from the page itself.
function post(res, payload) {
  const safe = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const body = `<!doctype html><meta charset="utf-8"><script>parent.postMessage(${safe},"*");<\/script>`;
  res.writeHead(200, {
    ...headers(),
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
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
        res.writeHead(200, { ...headers(), "content-type": "text/html; charset=utf-8" });
        return void res.end("<!doctype html><title>OpenCode Zen Free</title>");
      }
      if (url.pathname === "/api/ping") return json(res, 200, { ok: true });
      if (url.pathname === "/api/usage" && req.method === "GET") {
        refreshTokenPanelData(magpieDir, { provider: PROVIDER });
        const stats = channelTokenStats(magpieDir, { provider: PROVIDER });
        return json(res, 200, stats ?? { day: "", total: 0, hours: new Array(24).fill(0), accounts: 0 });
      }
      if (url.pathname === "/api/page-data" && req.method === "GET") {
        refreshTokenPanelData(magpieDir, { provider: PROVIDER });
        const stats = channelTokenStats(magpieDir, { provider: PROVIDER });
        return post(res, {
          zenFreePage: true,
          kind: "usage",
          nonce: url.searchParams.get("nonce") || "",
          ok: true,
          data: stats ?? { day: "", total: 0, hours: new Array(24).fill(0), accounts: 0 },
        });
      }
      if (url.pathname === "/api/doctor" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return text(res, 200, formatDoctorReport(buildDoctorReport(magpieDir), lang));
      }
      if (url.pathname === "/api/doctor-frame" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return post(res, {
          zenFreePage: true,
          kind: "doctor",
          nonce: url.searchParams.get("nonce") || "",
          ok: true,
          text: formatDoctorReport(buildDoctorReport(magpieDir), lang),
        });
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
      if (url.pathname === "/api/sync-frame" && req.method === "GET") {
        const synced = await syncProxyAccounts({
          magpieDir,
          client: input?.client,
          isMagpieHost: true,
          currentSlot,
          scope: "all",
          returnPrimary: false,
          pluginProviderId: PROVIDER,
        });
        const nonce = url.searchParams.get("nonce") || "";
        if (!synced.ok) {
          return post(res, { zenFreePage: true, kind: "sync", nonce, ok: false, error: synced.error });
        }
        return post(res, {
          zenFreePage: true,
          kind: "sync",
          nonce,
          ok: true,
          message:
            synced.added > 0
              ? `已新增 ${synced.added} 个代理账号，共 ${synced.total} 个代理已绑定。`
              : `全部 ${synced.total} 个 Magpie 代理账号均已同步绑定。`,
        });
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
