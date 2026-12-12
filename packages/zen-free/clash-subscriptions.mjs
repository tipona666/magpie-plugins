import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import tls from "node:tls";
import {
  allocateAccountName,
  allocateSlotKey,
  authAccountName,
  bindAccountProxies,
  buildAccountAuth,
  externalProxyFingerprint,
  normalizeCustomProxyUrl,
  parseImportedProxies,
  persistExtraAccounts,
  readJsonFileForRead,
  readZenFreeAccounts,
  removeAccountsFromMagpie,
  sanitizeAccountLabel,
  sanitizeProxyUrl,
  unbindAccountProxies,
  withFileLock,
  writeJsonDurableWithBackup,
} from "./magpie-proxies.mjs";
import { appendSubscriptionLogs } from "./subscription-logs.mjs";
import { clashSubscriptionSyncKey, mergeSyncedClashSubscriptions, portableClashSource } from "./clash-sync.mjs";

const SUBSCRIPTIONS_FILE = "zen-free-subscriptions.json";
const MAX_SUBSCRIPTION_BYTES = 8 << 20;
const DEFAULT_SLOT_COUNT = 10;
const MAX_SLOT_COUNT = 50;
const DEFAULT_ROTATE_EVERY_MIN = 60;
const DEFAULT_REFRESH_EVERY_MIN = 360;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_PROBE_CONCURRENCY = 8;
// A single status answer is not proof a node died: connection-level blips are
// common on shared links. One more attempt absorbs them without doubling the
// cost of a node that simply times out.
const DEFAULT_PROBE_ATTEMPTS = 2;
const DEFAULT_PROBE_RETRY_DELAY_MS = 600;
// Retry backoff for a slot paused after its probe failed: fast at first, then
// slow enough that a dead node costs nothing until it is worth checking again.
const PAUSE_BACKOFF_MIN = [1, 2, 5, 10, 20, 30, 60];
// A request-level failure counts toward a pause only when it repeats inside
// this window, and only after a confirmation probe says the node itself died.
const REQUEST_FAILURE_WINDOW_MS = 120_000;
const REQUEST_FAILURE_THRESHOLD = 2;

const INFO_NODE_RE =
  /(剩余流量|套餐到期|过期时间|到期时间|距离下次重置|流量重置|官网|防失联|最新网址|更新订阅|traffic|expire|reset\s*day)/i;
const DATE_RE = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/;

const NON_HTTP_SCHEMES = new Set([
  "ss",
  "ssr",
  "vmess",
  "vless",
  "trojan",
  "hysteria",
  "hysteria2",
  "hy2",
  "tuic",
  "anytls",
  "wireguard",
  "wg",
  "snell",
  "ssh",
  "mieru",
]);

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function redactSubscriptionUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const u = new URL(value);
    const hasQuery = Boolean(u.search);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return hasQuery ? `${u.href}?...` : u.href;
  } catch {
    return value.slice(0, 80);
  }
}

export function parseSubscriptionUserinfo(headerValue) {
  const raw = String(headerValue ?? "").trim();
  if (!raw) return null;
  const out = { upload: 0, download: 0, total: 0, expire: 0 };
  let found = false;
  for (const part of raw.split(/[;,]/)) {
    const [kRaw, vRaw] = part.split("=");
    if (!kRaw || vRaw === undefined) continue;
    const key = kRaw.trim().toLowerCase();
    const num = Number(vRaw.trim());
    if (!Number.isFinite(num) || num < 0) continue;
    if (key === "upload" || key === "download" || key === "total" || key === "expire") {
      out[key] = Math.trunc(num);
      found = true;
    }
  }
  return found ? out : null;
}

function extractExpireFromInfoNodes(nodeNames) {
  for (const name of nodeNames) {
    if (!/(到期|过期|expire|valid)/i.test(name)) continue;
    const m = DATE_RE.exec(name);
    if (!m) continue;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) continue;
    const ts = Date.UTC(year, month - 1, day, 23, 59, 59);
    if (Number.isFinite(ts)) return Math.floor(ts / 1000);
  }
  return 0;
}

export function extractSubscriptionTitle(headers, sourceUrl = "") {
  const getHeader = (name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return headers.get(name) ?? "";
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return String(v ?? "");
    }
    return "";
  };

  const titleHeader = getHeader("profile-title").trim();
  if (titleHeader) {
    if (/^base64:/i.test(titleHeader)) {
      try {
        const decoded = Buffer.from(titleHeader.slice(7).trim(), "base64").toString("utf8");
        const clean = sanitizeAccountLabel(decoded);
        if (clean) return clean;
      } catch {}
    } else {
      const clean = sanitizeAccountLabel(titleHeader);
      if (clean) return clean;
    }
  }

  const cd = getHeader("content-disposition");
  if (cd) {
    const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
    if (utf8Match) {
      try {
        const clean = sanitizeAccountLabel(
          decodeURIComponent(utf8Match[1].trim()).replace(/\.(ya?ml|txt|json)$/i, ""),
        );
        if (clean) return clean;
      } catch {}
    }
    const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    if (plainMatch) {
      const clean = sanitizeAccountLabel(plainMatch[1].trim().replace(/\.(ya?ml|txt|json)$/i, ""));
      if (clean) return clean;
    }
  }

  const raw = String(sourceUrl ?? "").trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return sanitizeAccountLabel(u.hostname) || "Clash Sub";
    } catch {}
  } else if (raw) {
    const base = basename(raw).replace(/\.(ya?ml|txt|json)$/i, "");
    const clean = sanitizeAccountLabel(base);
    if (clean) return clean;
  }
  return "Clash Sub";
}

function unquoteYamlScalar(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  // Strip trailing inline comment preceded by whitespace
  const commentIdx = value.search(/\s+#/);
  if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
  return value;
}

function splitTopLevelCommas(inner) {
  const parts = [];
  let current = "";
  let quote = "";
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        current += inner[++i];
      } else if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        current += inner[++i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function splitYamlKeyValue(entry) {
  let quote = "";
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < entry.length) {
        i++;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ":" && depth === 0) {
      const next = entry[i + 1];
      if (next === undefined || /\s/.test(next) || next === '"' || next === "'") {
        return [unquoteYamlScalar(entry.slice(0, i)), unquoteYamlScalar(entry.slice(i + 1))];
      }
    }
  }
  return null;
}

function parseFlowYamlObject(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  const endIdx = trimmed.lastIndexOf("}");
  if (endIdx <= 0) return null;
  const inner = trimmed.slice(1, endIdx);
  const obj = {};
  for (const part of splitTopLevelCommas(inner)) {
    const kv = splitYamlKeyValue(part.trim());
    if (!kv) continue;
    const [key, val] = kv;
    if (key) obj[key] = val;
  }
  return obj;
}

function parseClashYamlProxies(yamlText) {
  const lines = stripBom(yamlText).split(/\r?\n/);
  let inProxies = false;
  let proxiesIndent = -1;
  let itemIndent = -1;
  let current = null;
  let currentFieldIndent = -1;
  const items = [];

  const flush = () => {
    if (current && Object.keys(current).length > 0) items.push(current);
    current = null;
    currentFieldIndent = -1;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inProxies) {
      if (/^proxies\s*:\s*(\[\s*\])?\s*(#.*)?$/i.test(trimmed)) {
        if (/\[\s*\]/.test(trimmed)) return [];
        inProxies = true;
        proxiesIndent = indent;
        itemIndent = -1;
      }
      continue;
    }

    // Leaving the proxies: section when a sibling or higher top-level key appears
    if (indent <= proxiesIndent && !trimmed.startsWith("-")) {
      flush();
      break;
    }

    if (trimmed.startsWith("-")) {
      if (itemIndent === -1) itemIndent = indent;
      if (indent === itemIndent) {
        flush();
        const afterDash = trimmed.slice(1).trim();
        if (!afterDash) {
          current = {};
          continue;
        }
        if (afterDash.startsWith("{")) {
          const parsed = parseFlowYamlObject(afterDash);
          if (parsed) items.push(parsed);
          continue;
        }
        current = {};
        const kv = splitYamlKeyValue(afterDash);
        if (kv && kv[0]) {
          current[kv[0]] = kv[1];
          currentFieldIndent = indent + (rawLine.slice(indent).indexOf(afterDash));
        }
        continue;
      }
    }

    if (!current) continue;
    if (currentFieldIndent === -1) currentFieldIndent = indent;
    // Skip deeply nested sub-objects (e.g. ws-opts, reality-opts, headers)
    if (indent > currentFieldIndent) continue;
    if (indent < currentFieldIndent && indent > itemIndent) {
      currentFieldIndent = indent;
    }
    const kv = splitYamlKeyValue(trimmed);
    if (kv && kv[0]) {
      current[kv[0]] = kv[1];
    }
  }
  flush();
  return items;
}

function formatHostForUrl(server) {
  const host = String(server ?? "").trim();
  if (!host) return "";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function normalizeClashProxyObject(obj) {
  if (!isObjectRecord(obj)) return { kind: "invalid" };
  const rawName = sanitizeAccountLabel(obj.name ?? obj.label ?? obj.alias ?? obj.remark ?? "");
  const rawType = String(obj.type ?? obj.protocol ?? obj.scheme ?? "")
    .trim()
    .toLowerCase();

  // Direct URL field in JSON-style subscription objects
  if (!rawType && (obj.url || obj.proxy || obj.address)) {
    const res = parseImportedProxies(
      JSON.stringify([
        {
          name: rawName,
          url: obj.url ?? obj.proxy ?? obj.address,
          user: obj.username ?? obj.user ?? "",
          pass: obj.password ?? obj.pass ?? "",
        },
      ]),
    );
    if (res.entries.length > 0) {
      const e = res.entries[0];
      return {
        kind: "supported",
        rawName: rawName || e.defaultName,
        node: {
          name: rawName || e.defaultName,
          protocol: new URL(e.bindingProxyRef).protocol.replace(/:$/, ""),
          bindingProxyRef: e.bindingProxyRef,
          storedProxyRef: e.storedProxyRef,
          proxyId: e.proxyId,
        },
      };
    }
    return { kind: "invalid", rawName };
  }

  if (NON_HTTP_SCHEMES.has(rawType)) {
    return { kind: "skipped", rawName, protocol: rawType };
  }
  if (!["http", "https", "socks5", "socks", "socks5h"].includes(rawType)) {
    return { kind: rawType ? "skipped" : "invalid", rawName, protocol: rawType };
  }

  const server = formatHostForUrl(obj.server ?? obj.host);
  const port = Number(obj.port);
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { kind: "invalid", rawName };
  }
  const tlsEnabled =
    obj.tls === true || String(obj.tls ?? "").trim().toLowerCase() === "true";
  const scheme =
    rawType === "https" || (rawType === "http" && tlsEnabled)
      ? "https"
      : rawType === "http"
        ? "http"
        : rawType === "socks5h"
          ? "socks5h"
          : "socks5";
  const user = String(obj.username ?? obj.user ?? "");
  const pass = String(obj.password ?? obj.pass ?? "");
  try {
    const u = new URL(`${scheme}://${server}:${port}`);
    if (user || pass) {
      u.username = user;
      u.password = pass;
    }
    const bindingProxyRef = u.href.replace(/\/$/, "");
    const storedProxyRef = sanitizeProxyUrl(bindingProxyRef);
    const name = rawName || `${server}:${port}`;
    return {
      kind: "supported",
      rawName: name,
      node: {
        name,
        protocol: scheme,
        bindingProxyRef,
        storedProxyRef,
        proxyId: externalProxyFingerprint(bindingProxyRef),
      },
    };
  } catch {
    return { kind: "invalid", rawName };
  }
}

function tryDecodeBase64Subscription(text) {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 16 || /[^A-Za-z0-9+/=_-]/.test(compact)) return null;
  try {
    const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    if (!decoded || /[\x00-\x08\x0E-\x1F]/.test(decoded)) return null;
    if (/(https?|socks5h?|socks|vmess|vless|ss|ssr|trojan|hysteria2?|tuic):\/\//i.test(decoded)) {
      return decoded;
    }
    if (/^\s*proxies\s*:/im.test(decoded)) {
      return decoded;
    }
  } catch {}
  return null;
}

function parseSocksShareUri(rawLine) {
  // Supports Clash / Shadowrocket socks://base64(user:pass@host:port)#name or socks://base64(user:pass)@host:port#name
  const trimmed = rawLine.trim();
  const m = /^socks:\/\/([^#\s]+)(?:#(.*))?$/i.exec(trimmed);
  if (!m) return null;
  let body = m[1];
  let name = "";
  if (m[2]) {
    try {
      name = decodeURIComponent(m[2]).trim();
    } catch {
      name = m[2].trim();
    }
  }
  const atIdx = body.lastIndexOf("@");
  try {
    if (atIdx > 0) {
      const credsB64 = body.slice(0, atIdx);
      const hostPort = body.slice(atIdx + 1);
      const creds = Buffer.from(credsB64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
        "utf8",
      );
      if (creds.includes(":")) {
        const sep = creds.indexOf(":");
        const u = encodeURIComponent(creds.slice(0, sep));
        const p = encodeURIComponent(creds.slice(sep + 1));
        return `${name ? `${name}=` : ""}socks5://${u}:${p}@${hostPort}`;
      }
    } else {
      const decoded = Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
        "utf8",
      );
      if (decoded.includes(":")) {
        return `${name ? `${name}=` : ""}socks5://${decoded}`;
      }
    }
  } catch {}
  return null;
}

export function parseClashSubscription(rawBody, { userinfoHeader = "" } = {}) {
  let body = stripBom(String(rawBody ?? "")).trim();
  const userinfo = parseSubscriptionUserinfo(userinfoHeader) ?? {
    upload: 0,
    download: 0,
    total: 0,
    expire: 0,
  };
  const nodes = [];
  const allNodeNames = [];
  const seenBinding = new Set();
  let skippedNonHttpCount = 0;
  let format = "unknown";

  if (!body) {
    return { format, userinfo, nodes, skippedNonHttpCount, totalParsedCount: 0 };
  }

  // Try base64 decode when body isn't YAML or JSON
  if (!body.startsWith("{") && !body.startsWith("[") && !/^\s*proxies\s*:/im.test(body)) {
    const decoded = tryDecodeBase64Subscription(body);
    if (decoded) {
      body = stripBom(decoded).trim();
      format = "base64";
    }
  }

  const pushSupported = (node) => {
    if (!node || !node.bindingProxyRef) return;
    if (seenBinding.has(node.bindingProxyRef)) return;
    seenBinding.add(node.bindingProxyRef);
    nodes.push(node);
  };

  if (body.startsWith("{") || body.startsWith("[")) {
    format = "json";
    try {
      const json = JSON.parse(body);
      const list = Array.isArray(json)
        ? json
        : isObjectRecord(json) && Array.isArray(json.proxies)
          ? json.proxies
          : isObjectRecord(json)
            ? [json]
            : [];
      for (const item of list) {
        if (typeof item === "string") {
          const parsed = parseImportedProxies(item);
          for (const e of parsed.entries) {
            if (e.bindingProxyRef === "direct") continue;
            allNodeNames.push(e.defaultName);
            pushSupported({
              name: e.defaultName,
              protocol: new URL(e.bindingProxyRef).protocol.replace(/:$/, ""),
              bindingProxyRef: e.bindingProxyRef,
              storedProxyRef: e.storedProxyRef,
              proxyId: e.proxyId,
            });
          }
          continue;
        }
        const norm = normalizeClashProxyObject(item);
        if (norm.rawName) allNodeNames.push(norm.rawName);
        if (norm.kind === "supported") pushSupported(norm.node);
        else if (norm.kind === "skipped") skippedNonHttpCount++;
      }
    } catch {
      return { format: "invalid-json", userinfo, nodes: [], skippedNonHttpCount: 0, totalParsedCount: 0 };
    }
  } else if (/^\s*proxies\s*:/im.test(body)) {
    format = "clash-yaml";
    const yamlItems = parseClashYamlProxies(body);
    for (const item of yamlItems) {
      const norm = normalizeClashProxyObject(item);
      if (norm.rawName) allNodeNames.push(norm.rawName);
      if (norm.kind === "supported") pushSupported(norm.node);
      else if (norm.kind === "skipped") skippedNonHttpCount++;
    }
  } else {
    if (format === "unknown") format = "text";
    const supportedLines = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("//")) continue;
      const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(line);
      if (schemeMatch) {
        const scheme = schemeMatch[1].toLowerCase();
        if (NON_HTTP_SCHEMES.has(scheme)) {
          skippedNonHttpCount++;
          const hashIdx = line.indexOf("#");
          if (hashIdx >= 0) {
            try {
              allNodeNames.push(decodeURIComponent(line.slice(hashIdx + 1)).trim());
            } catch {
              allNodeNames.push(line.slice(hashIdx + 1).trim());
            }
          }
          continue;
        }
        if (scheme === "socks") {
          const converted = parseSocksShareUri(line);
          if (converted) {
            supportedLines.push(converted);
            continue;
          }
        }
      }
      supportedLines.push(line);
    }
    if (supportedLines.length > 0) {
      const parsed = parseImportedProxies(supportedLines.join("\n"));
      for (const e of parsed.entries) {
        if (e.bindingProxyRef === "direct") continue;
        allNodeNames.push(e.defaultName);
        pushSupported({
          name: e.defaultName,
          protocol: new URL(e.bindingProxyRef).protocol.replace(/:$/, ""),
          bindingProxyRef: e.bindingProxyRef,
          storedProxyRef: e.storedProxyRef,
          proxyId: e.proxyId,
        });
      }
    }
  }

  if (!userinfo.expire && allNodeNames.length > 0) {
    userinfo.expire = extractExpireFromInfoNodes(allNodeNames);
  }

  return {
    format,
    userinfo,
    nodes,
    skippedNonHttpCount,
    totalParsedCount: nodes.length + skippedNonHttpCount,
  };
}

function buildFilterMatcher(token) {
  const clean = String(token ?? "").trim();
  if (!clean) return null;
  if (/[|^$.*+?()[\]]/.test(clean)) {
    try {
      const re = new RegExp(clean, "i");
      return (name) => re.test(name);
    } catch {}
  }
  const lower = clean.toLowerCase();
  return (name) => name.toLowerCase().includes(lower);
}

export function filterClashNodes(nodes, filterExpr = "") {
  const raw = String(filterExpr ?? "").trim();
  const includes = [];
  const excludes = [];
  if (raw) {
    for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
      if ((token.startsWith("-") || token.startsWith("!")) && token.length > 1) {
        const matcher = buildFilterMatcher(token.slice(1));
        if (matcher) excludes.push(matcher);
      } else {
        const matcher = buildFilterMatcher(token);
        if (matcher) includes.push(matcher);
      }
    }
  }

  return nodes.filter((node) => {
    const name = String(node?.name ?? "");
    const explicitlyIncluded = includes.length > 0 && includes.some((fn) => fn(name));
    if (INFO_NODE_RE.test(name) && !explicitlyIncluded) return false;
    if (includes.length > 0 && !explicitlyIncluded) return false;
    if (excludes.some((fn) => fn(name))) return false;
    return true;
  });
}

// ---- Proxy Health Probing (pure node:net + node:tls; supports HTTP, HTTPS, SOCKS5/SOCKS5h) ----

function readExactBytes(socket, n, state) {
  return new Promise((resolve, reject) => {
    const tryFulfill = () => {
      if (state.buf.length >= n) {
        const out = state.buf.subarray(0, n);
        state.buf = state.buf.subarray(n);
        cleanup();
        resolve(out);
      }
    };
    const onData = (chunk) => {
      state.buf = Buffer.concat([state.buf, chunk]);
      tryFulfill();
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("proxy closed connection during handshake"));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onErr);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    if (state.buf.length >= n) {
      tryFulfill();
      return;
    }
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
  });
}

function readUntilDelimiter(socket, delimiterBuf, maxBytes, state) {
  return new Promise((resolve, reject) => {
    const tryFulfill = () => {
      const idx = state.buf.indexOf(delimiterBuf);
      if (idx >= 0) {
        const out = state.buf.subarray(0, idx + delimiterBuf.length);
        state.buf = state.buf.subarray(idx + delimiterBuf.length);
        cleanup();
        resolve(out);
        return true;
      }
      if (state.buf.length > maxBytes) {
        cleanup();
        reject(new Error("proxy response header too large"));
        return true;
      }
      return false;
    };
    const onData = (chunk) => {
      state.buf = Buffer.concat([state.buf, chunk]);
      tryFulfill();
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("proxy closed before completing response header"));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onErr);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    if (tryFulfill()) return;
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
  });
}

function decodeChunkedBody(buf) {
  const parts = [];
  let offset = 0;
  while (offset < buf.length) {
    const crlf = buf.indexOf("\r\n", offset);
    if (crlf < 0) break;
    const sizeHex = buf.subarray(offset, crlf).toString("ascii").split(";")[0].trim();
    const size = parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = crlf + 2;
    const end = Math.min(buf.length, start + size);
    parts.push(buf.subarray(start, end));
    offset = end + 2;
  }
  return Buffer.concat(parts);
}

function readHttpResponse(socket, state, maxBodyBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let chunks = state.buf.length ? [state.buf] : [];
    let totalBytes = state.buf.length;
    state.buf = Buffer.alloc(0);
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks);
      const sepIdx = raw.indexOf("\r\n\r\n");
      if (sepIdx < 0) {
        reject(new Error("malformed HTTP response"));
        return;
      }
      const headerText = raw.subarray(0, sepIdx).toString("latin1");
      const lines = headerText.split("\r\n");
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] ?? "");
      if (!statusMatch) {
        reject(new Error("invalid HTTP status line"));
        return;
      }
      const status = Number(statusMatch[1]);
      const headers = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(":");
        if (idx > 0) {
          headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
        }
      }
      let bodyBuf = raw.subarray(sepIdx + 4);
      if ((headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked")) {
        bodyBuf = decodeChunkedBody(bodyBuf);
      }
      resolve({ status, headers, body: bodyBuf.toString("utf8") });
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes >= maxBodyBytes) finish();
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", finish);
      socket.off("close", finish);
      socket.off("error", fail);
    };

    socket.on("data", onData);
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", fail);
  });
}

function connectSocket(host, port, useTls) {
  return new Promise((resolve, reject) => {
    const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const sock = useTls
      ? tls.connect({ host: cleanHost, port, servername: cleanHost })
      : net.connect({ host: cleanHost, port });
    const event = useTls ? "secureConnect" : "connect";
    const onOk = () => {
      sock.off("error", onErr);
      resolve(sock);
    };
    const onErr = (err) => {
      sock.off(event, onOk);
      sock.destroy();
      reject(err);
    };
    sock.once(event, onOk);
    sock.once("error", onErr);
  });
}

function upgradeToTls(socket, servername) {
  return new Promise((resolve, reject) => {
    const cleanHost =
      servername.startsWith("[") && servername.endsWith("]")
        ? servername.slice(1, -1)
        : servername;
    const tlsSock = tls.connect({ socket, servername: cleanHost });
    const onOk = () => {
      tlsSock.off("error", onErr);
      resolve(tlsSock);
    };
    const onErr = (err) => {
      tlsSock.off("secureConnect", onOk);
      tlsSock.destroy();
      reject(err);
    };
    tlsSock.once("secureConnect", onOk);
    tlsSock.once("error", onErr);
  });
}

async function socks5Connect(socket, state, proxyUrl, targetHost, targetPort) {
  const user = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : "";
  const pass = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : "";
  const hasAuth = Boolean(user || pass);
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));

  const methodResp = await readExactBytes(socket, 2, state);
  if (methodResp[0] !== 0x05 || methodResp[1] === 0xff) {
    throw new Error("SOCKS5 handshake rejected");
  }
  if (methodResp[1] === 0x02) {
    const uBuf = Buffer.from(user, "utf8");
    const pBuf = Buffer.from(pass, "utf8");
    if (uBuf.length > 255 || pBuf.length > 255) throw new Error("SOCKS5 credentials too long");
    socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
    const authResp = await readExactBytes(socket, 2, state);
    if (authResp[1] !== 0x00) throw new Error("SOCKS5 authentication failed");
  } else if (methodResp[1] !== 0x00) {
    throw new Error(`Unsupported SOCKS5 auth method ${methodResp[1]}`);
  }

  const cleanTarget =
    targetHost.startsWith("[") && targetHost.endsWith("]")
      ? targetHost.slice(1, -1)
      : targetHost;
  const ipType = net.isIP(cleanTarget);
  let addrBuf;
  let atyp;
  if (ipType === 4) {
    atyp = 0x01;
    addrBuf = Buffer.from(cleanTarget.split(".").map((n) => Number(n)));
  } else {
    const domainBuf = Buffer.from(cleanTarget, "utf8");
    if (domainBuf.length > 255) throw new Error("Target host too long for SOCKS5");
    atyp = 0x03;
    addrBuf = Buffer.concat([Buffer.from([domainBuf.length]), domainBuf]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf]));

  const head = await readExactBytes(socket, 4, state);
  if (head[0] !== 0x05 || head[1] !== 0x00) {
    throw new Error(`SOCKS5 CONNECT failed (code ${head[1]})`);
  }
  if (head[3] === 0x01) {
    await readExactBytes(socket, 6, state);
  } else if (head[3] === 0x04) {
    await readExactBytes(socket, 18, state);
  } else if (head[3] === 0x03) {
    const lenBuf = await readExactBytes(socket, 1, state);
    await readExactBytes(socket, lenBuf[0] + 2, state);
  } else {
    throw new Error(`Unknown SOCKS5 reply ATYP ${head[3]}`);
  }
}

// One HTTP request through an HTTP(S) or SOCKS5 proxy: CONNECT for TLS
// targets, absolute-form for cleartext through an HTTP proxy, SOCKS5 CONNECT
// for both. Every probe and exit-IP lookup goes through this one path so they
// cannot drift apart.
export async function httpRequestViaProxy(
  bindingProxyRef,
  targetUrl,
  {
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    signal,
    method = "GET",
    headers = {},
    maxBodyBytes = 512 * 1024,
  } = {},
) {
  if (signal?.aborted) throw new Error("aborted");
  const proxyUrl = new URL(normalizeCustomProxyUrl(bindingProxyRef));
  const target = new URL(targetUrl);
  const targetIsHttps = target.protocol === "https:";
  const targetPort = Number(target.port) || (targetIsHttps ? 443 : 80);
  const proxyIsSocks = proxyUrl.protocol === "socks5:" || proxyUrl.protocol === "socks5h:";
  const proxyIsHttps = proxyUrl.protocol === "https:";
  const proxyPort = Number(proxyUrl.port) || (proxyIsSocks ? 1080 : proxyIsHttps ? 443 : 80);
  const path = `${target.pathname || "/"}${target.search || ""}`;
  const requestHead = (extra = []) =>
    `${[`Host: ${target.host}`, ...extra, "Connection: close"].join("\r\n")}\r\n\r\n`;

  let socket = null;
  let activeSocket = null;
  let timer = null;
  const abortAll = () => {
    try {
      activeSocket?.destroy(new Error("aborted"));
      socket?.destroy(new Error("aborted"));
    } catch {}
  };
  signal?.addEventListener("abort", abortAll, { once: true });

  try {
    const work = (async () => {
      socket = await connectSocket(proxyUrl.hostname, proxyPort, proxyIsHttps);
      activeSocket = socket;
      const state = { buf: Buffer.alloc(0) };
      const custom = Object.entries(headers ?? {})
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => `${key}: ${value}`);
      if (proxyIsSocks) {
        await socks5Connect(socket, state, proxyUrl, target.hostname, targetPort);
        if (targetIsHttps) {
          activeSocket = await upgradeToTls(socket, target.hostname);
          state.buf = Buffer.alloc(0);
        }
        activeSocket.write(`${method} ${path} HTTP/1.1\r\n${requestHead(custom)}`);
      } else {
        const user = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : "";
        const pass = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : "";
        const authHeader =
          user || pass
            ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`
            : "";
        if (targetIsHttps) {
          socket.write(
            `CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\nHost: ${target.hostname}:${targetPort}\r\n${authHeader ? `${authHeader}\r\n` : ""}Connection: keep-alive\r\n\r\n`,
          );
          const connectResp = await readUntilDelimiter(socket, Buffer.from("\r\n\r\n"), 16384, state);
          const statusLine = connectResp.toString("latin1").split("\r\n")[0] ?? "";
          if (!/^HTTP\/\d\.\d\s+200\b/.test(statusLine)) {
            throw new Error(`HTTP CONNECT rejected: ${statusLine.slice(0, 60)}`);
          }
          activeSocket = await upgradeToTls(socket, target.hostname);
          state.buf = Buffer.alloc(0);
          activeSocket.write(`${method} ${path} HTTP/1.1\r\n${requestHead(custom)}`);
        } else {
          const head = requestHead(authHeader ? [...custom, authHeader] : custom);
          socket.write(`${method} ${target.href} HTTP/1.1\r\n${head}`);
        }
      }
      return await readHttpResponse(activeSocket, state, maxBodyBytes);
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abortAll();
        reject(new Error("probe timeout"));
      }, timeoutMs);
      timer.unref?.();
    });

    return await Promise.race([work, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortAll);
    try {
      activeSocket?.destroy();
      socket?.destroy();
    } catch {}
  }
}

export async function probeProxyNode(
  bindingProxyRef,
  targetUrl,
  { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, signal } = {},
) {
  if (signal?.aborted) return { ok: false, latencyMs: 0, error: "aborted" };
  const startedAt = Date.now();
  try {
    const response = await httpRequestViaProxy(bindingProxyRef, targetUrl, {
      timeoutMs,
      signal,
      headers: {
        Authorization: "Bearer public",
        "X-Opencode-Client": "cli",
        Accept: "application/json",
      },
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    let parsed;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new Error("non-JSON response");
    }
    if (!Array.isArray(parsed?.data)) throw new Error("invalid models payload");
    return { ok: true, latencyMs: Math.max(1, Date.now() - startedAt) };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: error?.message || "probe failed",
    };
  }
}

// Which failures are worth a second look: quick connection-level errors and
// 5xx answers are blips; a timeout is a dead node, and a 4xx (429 included) is
// Zen answering, not the link failing.
function shouldRetryProbe(res, elapsedMs) {
  if (res?.ok) return false;
  const message = String(res?.error ?? "");
  if (/^HTTP 5\d\d\b/.test(message)) return true;
  if (/^HTTP \d{3}\b/.test(message)) return false;
  if (/timeout|timed out|abort/i.test(message)) return false;
  return elapsedMs < 2_500;
}

async function probeNodeWithRetry(
  probeNode,
  node,
  targetUrl,
  { timeoutMs, signal, attempts, retryDelayMs },
) {
  const total = Math.max(1, Math.min(5, Number(attempts) || DEFAULT_PROBE_ATTEMPTS));
  let last = { ok: false, latencyMs: 0, error: "probe failed" };
  let used = 0;
  for (let attempt = 1; attempt <= total; attempt++) {
    if (signal?.aborted) break;
    used = attempt;
    const startedAt = Date.now();
    last = await probeNode(node.bindingProxyRef, targetUrl, { timeoutMs, signal });
    if (last?.ok || attempt >= total) break;
    if (!shouldRetryProbe(last, Date.now() - startedAt)) break;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, Number(retryDelayMs) || 0));
      timer.unref?.();
    });
  }
  return { ...last, attempts: used || 1 };
}

export async function probeProxyNodes(
  nodes,
  targetUrl,
  {
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    concurrency = DEFAULT_PROBE_CONCURRENCY,
    signal,
    probeNode = probeProxyNode,
    exitIpProbe,
    attempts = DEFAULT_PROBE_ATTEMPTS,
    retryDelayMs = DEFAULT_PROBE_RETRY_DELAY_MS,
  } = {},
) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const results = new Array(nodes.length);
  const limit = Math.max(1, Math.min(concurrency, nodes.length));
  let cursor = 0;

  async function worker() {
    while (cursor < nodes.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      const node = nodes[idx];
      const checkedAt = Date.now();
      const res = await probeNodeWithRetry(probeNode, node, targetUrl, {
        timeoutMs,
        signal,
        attempts,
        retryDelayMs,
      });
      // A node that answers is asked where it answers from: two nodes behind
      // one egress IP share one free allowance, so only one of them is worth
      // a slot. The lookup is best-effort; a node that cannot say keeps its
      // own slot and is never deduped away.
      let exitIp = "";
      let exitIpError = "";
      if (res?.ok && typeof exitIpProbe === "function" && !signal?.aborted) {
        try {
          const ipRes = await exitIpProbe(node.bindingProxyRef, { timeoutMs, signal });
          if (ipRes?.ok && typeof ipRes.ip === "string" && ipRes.ip) exitIp = ipRes.ip;
          else exitIpError = String(ipRes?.error ?? "exit ip probe failed");
        } catch (error) {
          exitIpError = String(error?.message ?? "exit ip probe failed");
        }
      }
      results[idx] = {
        ...node,
        healthy: Boolean(res?.ok),
        latencyMs: Number.isFinite(res?.latencyMs) ? Math.max(1, Math.round(res.latencyMs)) : 0,
        lastError: res?.ok ? "" : String(res?.error ?? "probe failed"),
        probeAttempts: Number(res?.attempts) || 1,
        exitIp,
        exitIpError,
        checkedAt,
      };
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results.filter(Boolean);
}

// ---- Subscription Fetching (URL or local YAML/text file) ----

function expandPath(rawPath) {
  let value = String(rawPath ?? "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export async function fetchClashSubscriptionSource(rawSource, { signal, timeoutMs = 15_000 } = {}) {
  const source = String(rawSource ?? "").trim();
  if (!source) {
    throw new Error("请输入 Clash 订阅链接（http/https）或本地订阅文件路径");
  }

  if (/^https?:\/\//i.test(source)) {
    const parsedUrl = new URL(source);
    if (!parsedUrl.hostname) throw new Error("无效的 Clash 订阅链接");
    const timeout = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(parsedUrl.href, {
      headers: {
        "user-agent": "clash-verge/v2.2.0",
        accept: "*/*",
      },
      signal: reqSignal,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`订阅链接返回 HTTP ${response.status}（${redactSubscriptionUrl(source)}）`);
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_SUBSCRIPTION_BYTES) {
      throw new Error("订阅内容超过 8 MB 限制");
    }
    const updateHours = Number(response.headers.get("profile-update-interval"));
    return {
      source: parsedUrl.href,
      text,
      userinfoHeader: response.headers.get("subscription-userinfo") ?? "",
      defaultTitle: extractSubscriptionTitle(response.headers, parsedUrl.href),
      suggestedRefreshMin:
        Number.isFinite(updateHours) && updateHours >= 1 && updateHours <= 168
          ? Math.round(updateHours * 60)
          : 0,
    };
  }

  const expanded = expandPath(source);
  const resolved = resolve(expanded);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error(`未找到本地订阅文件，且不是合法的 http(s):// 订阅链接：${expanded}`);
  }
  if (!st.isFile()) throw new Error(`路径不是文件：${resolved}`);
  if (st.size > MAX_SUBSCRIPTION_BYTES) throw new Error(`订阅文件超过 8 MB 限制：${resolved}`);
  return {
    source: resolved,
    text: readFileSync(resolved, "utf8"),
    userinfoHeader: "",
    defaultTitle: extractSubscriptionTitle(null, resolved),
    suggestedRefreshMin: 0,
  };
}

// ---- Persistent Store & Fixed-Slot Rotation ----

function subscriptionsFilePath(magpieDir) {
  return join(magpieDir, SUBSCRIPTIONS_FILE);
}

function readStoredClashSubscriptions(magpieDir) {
  if (!magpieDir) return [];
  const { data } = readJsonFileForRead(subscriptionsFilePath(magpieDir));
  if (!data || !Array.isArray(data.subscriptions)) return [];
  return data.subscriptions.filter((item) => isObjectRecord(item) && typeof item.id === "string");
}

export function readClashSubscriptions(magpieDir) {
  if (!magpieDir) return [];
  const auth = readJsonFileForRead(join(magpieDir, "plugin-auth.json"));
  return mergeSyncedClashSubscriptions(readStoredClashSubscriptions(magpieDir), readZenFreeAccounts(magpieDir), { authReadable: !!auth.data });
}

export async function reconcileClashSubscriptionSync({ magpieDir, client, isMagpieHost = false, currentSlot = "", pluginProviderId = "opencode-zen-free" }) {
  if (!magpieDir) return;
  const accounts = readZenFreeAccounts(magpieDir, pluginProviderId);
  const subs = readClashSubscriptions(magpieDir);
  const updates = [];
  for (const sub of subs) {
    const primary = accounts.find((account) => account.auth?.metadata?.clashSubId === sub.id && Number(account.auth.metadata.clashSlotIndex) === 1);
    if (!primary || primary.auth.key !== "public") continue;
    const key = clashSubscriptionSyncKey(sub);
    updates.push({ slotKey: primary.slotKey, auth: { ...primary.auth, key } });
  }
  await persistExtraAccounts({ magpieDir, client, isMagpieHost, currentSlot, pluginProviderId, entries: updates });
  const path = subscriptionsFilePath(magpieDir);
  await withFileLock(`${path}.lock`, () => {
    // Re-read after waiting on auth writes: an import or management action
    // may have completed while its native account event was being handled.
    const latest = readClashSubscriptions(magpieDir);
    if (JSON.stringify(readStoredClashSubscriptions(magpieDir)) !== JSON.stringify(latest)) writeJsonDurableWithBackup(path, { version: 1, subscriptions: latest });
  });
}

async function fetchSubscriptionRecord(sub, options = {}) {
  try {
    return await fetchClashSubscriptionSource(sub.url, options);
  } catch (error) {
    if (/^https?:\/\//i.test(sub.url) || !sub.portableSource) throw error;
    return { source: sub.url, text: sub.portableSource, userinfoHeader: "", defaultTitle: sub.name || "Clash Sub", suggestedRefreshMin: 0 };
  }
}

async function updateClashSubscriptionsFile(magpieDir, mutator) {
  const filePath = subscriptionsFilePath(magpieDir);
  return withFileLock(`${filePath}.lock`, async () => {
    const existing = readClashSubscriptions(magpieDir);
    const result = await mutator(existing);
    writeJsonDurableWithBackup(filePath, {
      version: 1,
      subscriptions: result.subscriptions,
    });
    return result.value;
  });
}

function stableSubscriptionId(source) {
  return `s${createHash("sha256").update(String(source ?? "")).digest("hex").slice(0, 8)}`;
}

function formatSlotAccountName(subName, slotIndex, totalSlots) {
  const clean = sanitizeAccountLabel(subName) || "Clash";
  const tagged = clean.startsWith("[") && clean.endsWith("]") ? clean : `[${clean}]`;
  if (totalSlots <= 1) return tagged;
  const width = totalSlots >= 100 ? 3 : 2;
  return `${tagged} #${String(slotIndex).padStart(width, "0")}`;
}

function clampInt(raw, fallback, min, max) {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

// Keep the first node seen per egress IP: slots are allowances, and two nodes
// leaving from one address share one. Nodes whose exit IP could not be read
// have no key and are all kept.
export function dedupeNodesByExitIp(nodes) {
  const seen = new Set();
  const kept = [];
  for (const node of nodes ?? []) {
    const ip = typeof node?.exitIp === "string" ? node.exitIp.trim() : "";
    if (ip) {
      if (seen.has(ip)) continue;
      seen.add(ip);
    }
    kept.push(node);
  }
  return kept;
}

function selectNodesForRound(healthyNodes, slotCount, cursor) {
  if (healthyNodes.length === 0 || slotCount <= 0) return [];
  // Strict 1-to-1 invariant: never assign the same proxy node to multiple slots.
  const count = Math.min(slotCount, healthyNodes.length);
  const start = ((cursor % healthyNodes.length) + healthyNodes.length) % healthyNodes.length;
  const picked = [];
  for (let i = 0; i < count; i++) {
    picked.push(healthyNodes[(start + i) % healthyNodes.length]);
  }
  return picked;
}

export function isPausedSlot(slot) {
  return slot?.status === "paused";
}

function pauseBackoffMs(attempts) {
  const step = Math.max(1, Math.floor(Number(attempts) || 1));
  const minutes = PAUSE_BACKOFF_MIN[Math.min(step - 1, PAUSE_BACKOFF_MIN.length - 1)];
  return minutes * 60_000;
}

const requestFailures = new Map();
const requestPauseInFlight = new Set();

function requestFailureKey(subId, slotIndex) {
  return `${subId}:${Number(slotIndex) || 0}`;
}

export function clearClashRequestFailure(subId, slotIndex) {
  if (!subId) return;
  requestFailures.delete(requestFailureKey(subId, slotIndex));
}

async function pauseClashSlot({
  magpieDir,
  subId,
  slotIndex,
  reason,
  client,
  isMagpieHost,
  currentSlot,
  pluginProviderId,
  now,
}) {
  let paused = null;
  await updateClashSubscriptionsFile(magpieDir, (subs) => ({
    subscriptions: subs.map((sub) => {
      if (sub.id !== subId) return sub;
      return {
        ...sub,
        slots: (sub.slots ?? []).map((slot) => {
          if (Number(slot.index) !== slotIndex || isPausedSlot(slot)) return slot;
          paused = pausedSlotMeta(slot, { attempts: 1, node: null, now, reason });
          return paused;
        }),
      };
    }),
    value: paused,
  }));
  if (!paused?.slotKey) return false;
  if (paused.accountName) {
    unbindAccountProxies(magpieDir, [paused.accountName], pluginProviderId);
  }
  await removeAccountsFromMagpie({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    slotKeys: [paused.slotKey],
  });
  return true;
}

// The probe cannot see a node that dies between refreshes. Two network-level
// request failures inside two minutes trigger one confirmation probe; if the
// node fails while another node of the same subscription answers, the slot is
// paused immediately instead of waiting for the next refresh interval.
// A global outage (control probe also fails) never pauses anyone.
export async function noteClashRequestFailure({
  magpieDir,
  subId,
  slotIndex,
  reason = "",
  baseURL = "https://opencode.ai/inference/v1",
  probeNode = probeProxyNode,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  now = Date.now(),
}) {
  const index = Number(slotIndex) || 0;
  // Slot 1 is the provider's own auth and is never removed.
  if (!magpieDir || !subId || index <= 1) return { paused: false };
  const key = requestFailureKey(subId, index);
  if (requestPauseInFlight.has(key)) return { paused: false };
  const previous = requestFailures.get(key);
  const count =
    previous && now - previous.lastAt <= REQUEST_FAILURE_WINDOW_MS ? previous.count + 1 : 1;
  requestFailures.set(key, { count, lastAt: now });
  if (count < REQUEST_FAILURE_THRESHOLD) return { paused: false, count };
  requestFailures.delete(key);

  const sub = readClashSubscriptions(magpieDir).find((item) => item.id === subId);
  const slot = (sub?.slots ?? []).find((item) => Number(item.index) === index);
  if (!slot?.slotKey || isPausedSlot(slot)) return { paused: false };
  const node =
    (sub.nodes ?? []).find((item) => item?.name === slot.nodeName) ??
    (sub.nodes ?? []).find((item) => item?.proxyId === slot.proxyId);
  if (!node?.bindingProxyRef) return { paused: false };

  requestPauseInFlight.add(key);
  try {
    const target = `${String(baseURL).replace(/\/+$/, "")}/models`;
    const [probed] = await probeProxyNodes([node], target, {
      timeoutMs,
      concurrency: 1,
      probeNode,
    });
    if (probed?.healthy) return { paused: false, confirmed: true };

    // Control: a different node of the same subscription. If it also fails,
    // Zen or the local network is down, not this proxy.
    const control = (sub.nodes ?? []).find(
      (item) => item?.healthy && item?.bindingProxyRef && item.name !== node.name,
    );
    if (!control) return { paused: false, control: "missing" };
    const [controlRes] = await probeProxyNodes([control], target, {
      timeoutMs,
      concurrency: 1,
      probeNode,
      attempts: 1,
    });
    if (!controlRes?.healthy) return { paused: false, control: "failed" };

    const paused = await pauseClashSlot({
      magpieDir,
      subId,
      slotIndex: index,
      reason: `request failed: ${reason || probed?.lastError || "connection error"}`,
      client,
      isMagpieHost,
      currentSlot,
      pluginProviderId,
      now,
    });
    return { paused };
  } finally {
    requestPauseInFlight.delete(key);
  }
}

function pausedSlotMeta(slot, { attempts, node, now, reason = "" }) {
  const nextAttempts = Math.max(1, Math.floor(Number(attempts) || 1));
  return {
    ...slot,
    status: "paused",
    attempts: nextAttempts,
    pausedAt: slot.pausedAt ?? now,
    lastProbeAt: now,
    nextRetryAt: now + pauseBackoffMs(nextAttempts),
    lastError: reason || node?.lastError || slot.lastError || "probe failed",
    exitIp: node?.exitIp || slot.exitIp || "",
  };
}

// Split probed nodes into: slots that can keep serving, slots that must be
// paused, and a pool for the remaining active slots. A paused slot comes back
// at its old index/name, pinned to its own node, only when that node probes
// healthy again.
export function planSlotsAfterProbe({ sub, probed, healthyNodes, desiredSlots, nextCursor, now }) {
  const byName = new Map(probed.map((node) => [node.name, node]));
  const byProxyId = new Map(probed.map((node) => [node.proxyId, node]));
  const paused = [];
  const assignments = [];
  const recoveredNames = new Set();
  const recoveredIps = new Set();
  const activeIps = new Set();
  for (const slot of Array.isArray(sub.slots) ? sub.slots : []) {
    if (isPausedSlot(slot)) continue;
    const node = byName.get(slot.nodeName) ?? byProxyId.get(slot.proxyId);
    const ip = node?.exitIp || slot.exitIp;
    if (ip) activeIps.add(ip);
  }

  for (const slot of Array.isArray(sub.slots) ? sub.slots : []) {
    const node = byName.get(slot.nodeName) ?? byProxyId.get(slot.proxyId);
    const healthy = Boolean(node?.healthy);
    if (isPausedSlot(slot)) {
      // The node vanished from the subscription: its pause has nothing left to
      // retry, so the slot is dropped instead of lingering forever.
      if (!node) continue;
      // One egress IP, one allowance: a recovered node must not collide with a
      // node that kept serving while it was paused.
      const ipCollision = Boolean(node?.exitIp && activeIps.has(node.exitIp));
      if (healthy && !ipCollision) {
        assignments.push({ slotIndex: slot.index, node });
        recoveredNames.add(node.name);
        if (node.exitIp) recoveredIps.add(node.exitIp);
      } else {
        paused.push(pausedSlotMeta(slot, { attempts: (slot.attempts || 0) + 1, node, now }));
      }
    } else if (!healthy) {
      // Slot 1 is the provider's own auth. It is never removed, so a dead node
      // there is rebound to a healthy node instead of pausing the whole plugin.
      if (Number(slot.index) === 1) continue;
      paused.push(pausedSlotMeta(slot, { attempts: 1, node, now }));
    }
  }

  const pool = dedupeNodesByExitIp(
    healthyNodes.filter(
      (node) =>
        !recoveredNames.has(node.name) && !(node.exitIp && recoveredIps.has(node.exitIp)),
    ),
  );
  const pausedCount = paused.length;
  const targetActive = Math.min(
    Math.max(0, desiredSlots - pausedCount),
    pool.length + assignments.length,
  );
  const picked = selectNodesForRound(
    pool,
    Math.max(0, targetActive - assignments.length),
    nextCursor,
  );
  return { assignments, picked, paused };
}

async function applySlotsToMagpie({
  magpieDir,
  sub,
  pickedNodes,
  assignments = [],
  pausedSlots = [],
  client,
  isMagpieHost = false,
  currentSlot = "",
  returnPrimary = false,
  pruneExcess = false,
  renameSlots = false,
  pluginProviderId = "opencode-zen-free",
  now = Date.now(),
}) {
  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const existingBySlot = new Map(existing.map((item) => [item.slotKey, item]));
  const subExisting = existing.filter((item) => item.auth?.metadata?.clashSubId === sub.id);
  const usedSlots = new Set(existing.map((item) => item.slotKey));
  const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));

  const slotMetas = (Array.isArray(sub.slots) ? sub.slots : [])
    .map((slot) => ({ ...slot, index: Number(slot?.index) }))
    .filter((slot) => Number.isInteger(slot.index) && slot.index > 0)
    .sort((a, b) => a.index - b.index);
  const pausedIndexes = new Set(pausedSlots.map((slot) => Number(slot.index)));
  const explicit = new Map();
  for (const item of assignments) {
    const slotIndex = Number(item?.slotIndex);
    if (Number.isInteger(slotIndex) && slotIndex > 0 && item?.node) {
      explicit.set(slotIndex, item.node);
    }
  }
  const activeMetas = slotMetas.filter((slot) => !pausedIndexes.has(slot.index));
  const maxIndex = Math.max(0, ...slotMetas.map((slot) => slot.index), ...explicit.keys());
  const totalForNaming = Math.max(maxIndex, pickedNodes.length + pausedSlots.length, 1);

  const plan = [];
  const nextSlotsMeta = [];
  const keptSlotKeys = new Set();
  const staleProxyNames = [];
  const assignedIndexes = new Set();

  function assignSlot(slotIndex, node, prevSlotMeta) {
    assignedIndexes.add(slotIndex);
    // Match existing account for this fixed slot (by clashSubId + clashSlotIndex first, then stored slotKey/accountName)
    const match =
      subExisting.find((item) => Number(item.auth?.metadata?.clashSlotIndex) === slotIndex) ??
      (prevSlotMeta?.slotKey ? existingBySlot.get(prevSlotMeta.slotKey) : undefined) ??
      (prevSlotMeta?.accountName
        ? existing.find((item) => item.lowerName === prevSlotMeta.accountName.toLowerCase())
        : undefined);

    const desiredName = formatSlotAccountName(sub.name, slotIndex, totalForNaming);
    let accountName;
    if (match && !renameSlots) {
      accountName = match.accountName || allocateAccountName(desiredName, usedLowerNames, sub.id);
    } else if (match && renameSlots) {
      if (match.lowerName) usedLowerNames.delete(match.lowerName);
      accountName = allocateAccountName(desiredName, usedLowerNames, sub.id);
      if (match.accountName && match.accountName.toLowerCase() !== accountName.toLowerCase()) {
        staleProxyNames.push(match.accountName);
      }
    } else if (
      prevSlotMeta?.accountName &&
      !usedLowerNames.has(String(prevSlotMeta.accountName).toLowerCase())
    ) {
      // A paused slot comes back under the exact name it had before.
      accountName = prevSlotMeta.accountName;
      usedLowerNames.add(accountName.toLowerCase());
    } else {
      accountName = allocateAccountName(desiredName, usedLowerNames, sub.id);
    }

    const slotKey =
      match?.slotKey ||
      prevSlotMeta?.slotKey ||
      allocateSlotKey(
        pluginProviderId,
        usedSlots,
        currentSlot,
        `${sub.id}${String(slotIndex).padStart(2, "0")}`,
      );
    usedSlots.add(slotKey);
    keptSlotKeys.add(slotKey);

    const auth = buildAccountAuth({
      accountName,
      proxyId: node.proxyId,
      proxyRef: node.storedProxyRef,
      proxyName: node.name,
      source: "clash-subscription",
      extraMetadata: {
        clashSubId: sub.id,
        clashSubName: sub.name,
        clashSlotIndex: slotIndex,
        clashNodeName: node.name,
        clashLatencyMs: node.latencyMs ?? 0,
        clashExitIp: node.exitIp ?? "",
        clashRotatedAt: now,
        clashExpire: sub.userinfo?.expire ?? 0,
      },
    });
    if (slotIndex === 1) {
      auth.key = clashSubscriptionSyncKey(sub);
    }

    plan.push({
      status: match ? "updated" : "added",
      slotIndex,
      slotKey,
      accountName,
      auth,
      bindingProxyRef: node.bindingProxyRef,
      nodeName: node.name,
      latencyMs: node.latencyMs ?? 0,
    });
    nextSlotsMeta.push({
      index: slotIndex,
      slotKey,
      accountName,
      nodeName: node.name,
      proxyId: node.proxyId,
      storedProxyRef: node.storedProxyRef,
      latencyMs: node.latencyMs ?? 0,
      exitIp: node.exitIp ?? "",
      assignedAt: now,
      status: "active",
    });
  }

  // Explicit assignments first: these are pinned nodes, e.g. a paused slot
  // whose probe just succeeded and must return under its old index and name.
  for (const [slotIndex, node] of [...explicit.entries()].sort((a, b) => a[0] - b[0])) {
    if (pausedIndexes.has(slotIndex)) continue;
    assignSlot(slotIndex, node, activeMetas.find((slot) => slot.index === slotIndex));
  }

  // Then active slots, in index order, take the next node from the round.
  const queue = [...pickedNodes];
  for (const meta of activeMetas) {
    if (explicit.has(meta.index)) continue;
    const node = queue.shift();
    if (!node) {
      // Keep the provider's own slot alive even when nothing healthy is left;
      // removing it would delete the plugin's auth entirely.
      if (Number(meta.index) === 1) {
        if (meta.slotKey) keptSlotKeys.add(meta.slotKey);
        nextSlotsMeta.push({ ...meta });
      }
      continue; // fewer nodes than slots: the tail slot is trimmed
    }
    assignSlot(meta.index, node, meta);
  }

  // Any node left over grows the subscription with new slots at the end.
  let nextIndex = maxIndex + 1;
  for (const node of queue) {
    while (pausedIndexes.has(nextIndex) || assignedIndexes.has(nextIndex)) nextIndex++;
    assignSlot(nextIndex, node, undefined);
    nextIndex++;
  }

  // Paused slots keep their metadata (index, name, key, node) but no account.
  for (const meta of pausedSlots) nextSlotsMeta.push({ ...meta });
  nextSlotsMeta.sort((a, b) => a.index - b.index);

  // Prune excess slots when shrinking slotCount (remove from plugin-auth.json & providers.json)
  let removedSlots = 0;
  if (pruneExcess) {
    const excessItems = subExisting.filter((item) => !keptSlotKeys.has(item.slotKey));
    const pausedKeys = pausedSlots.map((slot) => slot.slotKey).filter(Boolean);
    const excessKeys = [...new Set([...excessItems.map((item) => item.slotKey), ...pausedKeys])];
    for (const item of excessItems) {
      if (item.accountName) staleProxyNames.push(item.accountName);
    }
    for (const paused of pausedSlots) {
      if (paused.accountName) staleProxyNames.push(paused.accountName);
    }
    const keptIndexes = new Set(nextSlotsMeta.map((slot) => slot.index));
    for (const oldSlot of slotMetas) {
      if (!keptIndexes.has(oldSlot.index) && oldSlot.accountName) {
        staleProxyNames.push(oldSlot.accountName);
      }
    }
    if (excessKeys.length > 0) {
      removedSlots = await removeAccountsFromMagpie({
        magpieDir,
        client,
        isMagpieHost,
        pluginProviderId,
        currentSlot,
        slotKeys: excessKeys,
      });
    }
  }

  // Clean old proxy bindings (from renames or pruned excess slots) before binding new slots
  const activeLower = new Set(plan.map((item) => item.accountName.toLowerCase()));
  const namesToUnbind = staleProxyNames.filter((n) => n && !activeLower.has(n.toLowerCase()));
  if (namesToUnbind.length > 0) {
    unbindAccountProxies(magpieDir, namesToUnbind, pluginProviderId);
  }

  // Bind all fixed slots directly in providers.json (accountProxies) without touching settings.json.
  bindAccountProxies(
    magpieDir,
    plan.map((item) => ({ accountName: item.accountName, proxyRef: item.bindingProxyRef })),
    pluginProviderId,
  );

  let primary = null;
  if (returnPrimary) {
    primary =
      plan.find((item) => item.status === "added") ??
      plan.find((item) => item.slotKey === pluginProviderId) ??
      plan[0];
  }

  const toPersist = plan.filter((item) => {
    if (primary && item === primary) return false;
    if (item.status === "added") return true;
    const prev = existingBySlot.get(item.slotKey)?.auth;
    return JSON.stringify(prev) !== JSON.stringify(item.auth);
  });

  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: toPersist,
  });

  return { plan, primary, slots: nextSlotsMeta, removed: removedSlots };
}

export async function importOrUpdateClashSubscription({
  magpieDir,
  url,
  name = "",
  portableSource = "",
  slotCount = DEFAULT_SLOT_COUNT,
  filter = "",
  rotateEveryMin = DEFAULT_ROTATE_EVERY_MIN,
  refreshEveryMin = DEFAULT_REFRESH_EVERY_MIN,
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  currentSlot = "",
  returnPrimary = false,
  pluginProviderId = "opencode-zen-free",
  signal,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeConcurrency = DEFAULT_PROBE_CONCURRENCY,
  probeNode = probeProxyNode,
  exitIpProbe,
}) {
  if (!magpieDir) {
    return { ok: false, error: "未检测到 Magpie 配置目录，无法保存 Clash 订阅配置。" };
  }

  let fetched;
  try {
    fetched = await fetchSubscriptionRecord({ url, name, portableSource }, { signal });
  } catch (error) {
    return { ok: false, error: `拉取 Clash 订阅失败：${error?.message || "网络错误"}` };
  }

  const parsed = parseClashSubscription(fetched.text, { userinfoHeader: fetched.userinfoHeader });
  if (parsed.nodes.length === 0) {
    const hint =
      parsed.skippedNonHttpCount > 0
        ? `订阅中共解析到 ${parsed.skippedNonHttpCount} 个非 HTTP/SOCKS5 节点（如 vmess/vless/trojan/ss/hysteria2），当前模式仅支持 HTTP/SOCKS5 节点。`
        : "未在订阅中解析到任何有效的 HTTP/SOCKS5 节点，请检查订阅链接或格式。";
    return { ok: false, error: hint };
  }

  const filtered = filterClashNodes(parsed.nodes, filter);
  if (filtered.length === 0) {
    return {
      ok: false,
      error: `订阅共解析到 ${parsed.nodes.length} 个 HTTP/SOCKS5 节点，但全部被过滤规则「${filter}」排除了。`,
    };
  }

  const probeTarget = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const probed = await probeProxyNodes(filtered, probeTarget, {
    timeoutMs: probeTimeoutMs,
    concurrency: probeConcurrency,
    signal,
    probeNode,
    ...(exitIpProbe ? { exitIpProbe } : {}),
  });

  const healthyNodes = probed
    .filter((n) => n.healthy)
    .sort((a, b) => (a.latencyMs || 99999) - (b.latencyMs || 99999));
  // Slots are per-egress-IP allowances: nodes sharing one address collapse to
  // the fastest of them before slots are picked.
  const distinctNodes = dedupeNodesByExitIp(healthyNodes);
  const unhealthyNodes = probed.filter((n) => !n.healthy);

  if (healthyNodes.length === 0) {
    const sampleErr = unhealthyNodes[0]?.lastError ? `（示例错误：${unhealthyNodes[0].lastError}）` : "";
    return {
      ok: false,
      error: `已检测 ${probed.length} 个 HTTP/SOCKS5 节点，但均未能连通 OpenCode Zen${sampleErr}。`,
    };
  }

  const now = Date.now();
  const subId = stableSubscriptionId(fetched.source);
  const finalName = sanitizeAccountLabel(name) || fetched.defaultTitle || "Clash Sub";
  const desiredSlots = clampInt(slotCount, DEFAULT_SLOT_COUNT, 1, MAX_SLOT_COUNT);
  const activeSlotCount = Math.min(desiredSlots, distinctNodes.length);
  const rotateMin = clampInt(rotateEveryMin, DEFAULT_ROTATE_EVERY_MIN, 0, 10080);
  const refreshMin = clampInt(
    refreshEveryMin,
    fetched.suggestedRefreshMin || DEFAULT_REFRESH_EVERY_MIN,
    10,
    10080,
  );

  const orderedNodes = [...healthyNodes, ...unhealthyNodes];
  const existingSubs = readClashSubscriptions(magpieDir);
  const prevSub = existingSubs.find((s) => s.id === subId || s.url === fetched.source);

  const nextSubDraft = {
    id: prevSub?.id ?? subId,
    name: finalName,
    url: fetched.source,
    portableSource: /^https?:\/\//i.test(fetched.source) ? "" : portableClashSource(parsed.nodes),
    configUpdatedAt: now,
    syncReady: prevSub?.syncReady || false,
    filter: String(filter ?? "").trim(),
    slotCount: desiredSlots,
    rotateEveryMin: rotateMin,
    refreshEveryMin: refreshMin,
    cursor: 0,
    userinfo: parsed.userinfo,
    skippedNonHttpCount: parsed.skippedNonHttpCount,
    totalParsedCount: parsed.totalParsedCount,
    nodes: orderedNodes,
    slots: prevSub?.slots ?? [],
    lastRefreshedAt: now,
    lastRotatedAt: now,
    lastError: "",
  };

  const picked = selectNodesForRound(distinctNodes, activeSlotCount, 0);
  const applied = await applySlotsToMagpie({
    magpieDir,
    sub: nextSubDraft,
    pickedNodes: picked,
    client,
    isMagpieHost,
    currentSlot,
    returnPrimary,
    pruneExcess: true,
    renameSlots: Boolean(prevSub && prevSub.name !== finalName),
    pluginProviderId,
    now,
  });
  nextSubDraft.slots = applied.slots;

  await updateClashSubscriptionsFile(magpieDir, (subs) => {
    const idx = subs.findIndex((s) => s.id === nextSubDraft.id);
    const updatedList = [...subs];
    if (idx >= 0) updatedList[idx] = nextSubDraft;
    else updatedList.push(nextSubDraft);
    return { subscriptions: updatedList, value: nextSubDraft };
  });

  return {
    ok: true,
    subscription: nextSubDraft,
    primary: applied.primary,
    healthyCount: healthyNodes.length,
    distinctCount: distinctNodes.length,
    probedCount: probed.length,
    skippedNonHttpCount: parsed.skippedNonHttpCount,
    activeSlots: applied.slots.length,
    added: applied.plan.filter((p) => p.status === "added").length,
    updated: applied.plan.filter((p) => p.status === "updated").length,
    removed: applied.removed,
  };
}

export async function updateClashSubscriptionSettings({
  magpieDir,
  subscriptionId,
  name,
  slotCount,
  filter,
  rotateEveryMin,
  refreshEveryMin,
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  currentSlot = "",
  returnPrimary = false,
  pluginProviderId = "opencode-zen-free",
  signal,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeConcurrency = DEFAULT_PROBE_CONCURRENCY,
  probeNode = probeProxyNode,
  exitIpProbe,
  now = Date.now(),
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。" };
  const allSubs = readClashSubscriptions(magpieDir);
  const sub = allSubs.find((s) => s.id === subscriptionId);
  if (!sub) return { ok: false, error: `未找到 ID 为 ${subscriptionId} 的 Clash 订阅。` };

  const rawName = typeof name === "string" ? name.trim() : "";
  const nextName = rawName ? sanitizeAccountLabel(rawName) || sub.name : sub.name;
  const renameSlots = nextName !== sub.name;

  const rawSlotCount = slotCount === undefined || slotCount === null ? "" : String(slotCount).trim();
  const nextSlotCount = rawSlotCount
    ? clampInt(rawSlotCount, sub.slotCount || DEFAULT_SLOT_COUNT, 1, MAX_SLOT_COUNT)
    : Math.max(1, Number(sub.slotCount) || DEFAULT_SLOT_COUNT);

  const rawFilter = typeof filter === "string" ? filter.trim() : "";
  let nextFilter = sub.filter ?? "";
  let filterChanged = false;
  if (rawFilter === "-" || rawFilter.toLowerCase() === "clear" || rawFilter === "清空") {
    nextFilter = "";
    filterChanged = nextFilter !== (sub.filter ?? "");
  } else if (rawFilter) {
    nextFilter = rawFilter;
    filterChanged = nextFilter !== (sub.filter ?? "");
  }

  const rawRotate =
    rotateEveryMin === undefined || rotateEveryMin === null ? "" : String(rotateEveryMin).trim();
  const nextRotateMin = rawRotate
    ? clampInt(rawRotate, sub.rotateEveryMin ?? DEFAULT_ROTATE_EVERY_MIN, 0, 10080)
    : Number(sub.rotateEveryMin ?? DEFAULT_ROTATE_EVERY_MIN);

  const rawRefresh =
    refreshEveryMin === undefined || refreshEveryMin === null ? "" : String(refreshEveryMin).trim();
  const nextRefreshMin = rawRefresh
    ? clampInt(rawRefresh, sub.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN, 10, 10080)
    : Number(sub.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN);

  // If filter changed, re-fetch & re-probe so the active pool matches the new filter accurately.
  if (filterChanged) {
    return importOrUpdateClashSubscription({
      magpieDir,
      url: sub.url,
      portableSource: sub.portableSource || "",
      name: nextName,
      slotCount: nextSlotCount,
      filter: nextFilter,
      rotateEveryMin: nextRotateMin,
      refreshEveryMin: nextRefreshMin,
      baseURL,
      client,
      isMagpieHost,
      currentSlot,
      returnPrimary,
      pluginProviderId,
      signal,
      probeTimeoutMs,
      probeConcurrency,
      probeNode,
      ...(exitIpProbe ? { exitIpProbe } : {}),
    });
  }

  const healthyNodes = dedupeNodesByExitIp(
    (sub.nodes ?? []).filter((n) => n?.healthy && n?.bindingProxyRef),
  );
  const priorPaused = (Array.isArray(sub.slots) ? sub.slots : [])
    .filter(isPausedSlot)
    .sort((a, b) => Number(a.index) - Number(b.index));
  const pausedSlots = priorPaused.slice(0, Math.min(priorPaused.length, nextSlotCount));
  const activeSlots = Math.max(0, nextSlotCount - pausedSlots.length);
  if (healthyNodes.length === 0 && activeSlots > 0) {
    return {
      ok: false,
      error: `订阅「${sub.name}」当前没有可用节点，请先刷新订阅并测活。`,
    };
  }

  const activeSlotCount = Math.min(activeSlots, healthyNodes.length);
  const cursor = Number.isInteger(sub.cursor) ? sub.cursor % Math.max(1, healthyNodes.length) : 0;
  const picked = selectNodesForRound(healthyNodes, activeSlotCount, cursor);

  const updatedDraft = {
    ...sub,
    name: nextName,
    configUpdatedAt: now,
    slotCount: nextSlotCount,
    filter: nextFilter,
    rotateEveryMin: nextRotateMin,
    refreshEveryMin: nextRefreshMin,
    cursor,
  };

  const applied = await applySlotsToMagpie({
    magpieDir,
    sub: updatedDraft,
    pickedNodes: picked,
    pausedSlots,
    client,
    isMagpieHost,
    currentSlot,
    returnPrimary,
    pruneExcess: true,
    renameSlots,
    pluginProviderId,
    now,
  });
  updatedDraft.slots = applied.slots;

  await updateClashSubscriptionsFile(magpieDir, (subs) => ({
    subscriptions: subs.map((s) => (s.id === updatedDraft.id ? updatedDraft : s)),
    value: updatedDraft,
  }));

  return {
    ok: true,
    subscription: updatedDraft,
    primary: applied.primary,
    healthyCount: healthyNodes.length,
    activeSlots: applied.slots.filter((slot) => !isPausedSlot(slot)).length,
    pausedSlots: applied.slots.filter(isPausedSlot).length,
    added: applied.plan.filter((p) => p.status === "added").length,
    updated: applied.plan.filter((p) => p.status === "updated").length,
    removed: applied.removed,
  };
}

export async function deleteClashSubscription({
  magpieDir,
  subscriptionId,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。" };
  const allSubs = readClashSubscriptions(magpieDir);
  const sub = allSubs.find((s) => s.id === subscriptionId);
  if (!sub) return { ok: false, error: `未找到 ID 为 ${subscriptionId} 的 Clash 订阅。` };

  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const matchingAccounts = existing.filter((item) => item.auth?.metadata?.clashSubId === sub.id);

  const slotKeys = new Set(matchingAccounts.map((item) => item.slotKey));
  const accountNames = new Set(matchingAccounts.map((item) => item.accountName).filter(Boolean));
  for (const s of sub.slots ?? []) {
    if (s?.slotKey && existing.some((item) => item.slotKey === s.slotKey)) {
      slotKeys.add(s.slotKey);
    }
    if (s?.accountName) accountNames.add(s.accountName);
  }

  const removedSlots = await removeAccountsFromMagpie({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    slotKeys: [...slotKeys],
  });
  if (accountNames.size > 0) {
    unbindAccountProxies(magpieDir, [...accountNames], pluginProviderId);
  }

  await updateClashSubscriptionsFile(magpieDir, (subs) => ({
    subscriptions: subs.filter((s) => s.id !== sub.id),
    value: null,
  }));

  return {
    ok: true,
    subscriptionId: sub.id,
    subscriptionName: sub.name,
    removedSlots,
  };
}

function slotLogChanges(before, after) {
  const previous = new Map((before?.slots || []).map((slot) => [Number(slot.index), slot]));
  const current = new Map((after?.slots || []).map((slot) => [Number(slot.index), slot]));
  const changes = [];
  for (const index of new Set([...previous.keys(), ...current.keys()])) {
    const from = previous.get(index);
    const to = current.get(index);
    const fromStatus = from ? (isPausedSlot(from) ? "paused" : "active") : "";
    const toStatus = to ? (isPausedSlot(to) ? "paused" : "active") : "";
    if (from?.nodeName === to?.nodeName && from?.exitIp === to?.exitIp && fromStatus === toStatus) continue;
    changes.push({
      slotIndex: index,
      accountName: to?.accountName || from?.accountName || "",
      fromNode: from?.nodeName || "",
      toNode: to?.nodeName || "",
      fromExitIp: from?.exitIp || "",
      toExitIp: to?.exitIp || "",
      fromStatus,
      toStatus,
    });
  }
  return changes.sort((a, b) => a.slotIndex - b.slotIndex);
}

async function loggedClashOperation(action, options, operation) {
  const { magpieDir, now = Date.now(), trigger = action === "poll" ? "auto" : "manual", subscriptionId = "" } = options;
  const before = readClashSubscriptions(magpieDir);
  const targets = subscriptionId ? before.filter((sub) => sub.id === subscriptionId) : before;
  const started = Date.now();
  let result;
  try {
    result = await operation({ ...options, now });
  } catch (error) {
    await appendSubscriptionLogs(magpieDir, [{
      at: now, action, trigger, status: "error",
      subscriptionId, subscriptionName: targets.length === 1 ? targets[0].name : "",
      durationMs: Date.now() - started,
      message: error?.message || String(error),
    }], { now, subscriptions: before });
    throw error;
  }
  const after = readClashSubscriptions(magpieDir);
  const entries = action === "poll"
    ? (targets.length ? [{
        action, trigger, status: result.failed > 0 || result.retried > 0 || result.skipped > 0 ? "warning" : "success",
        counts: { checked: targets.length, ...result },
      }] : [])
    : (result.details || []).map((detail) => {
        const previous = before.find((sub) => sub.id === detail.id);
        const current = after.find((sub) => sub.id === detail.id);
        const retryErrors = action === "retry" && detail.retried > 0
          ? (current?.slots || []).filter((slot) => isPausedSlot(slot) && slot.lastProbeAt === now).map((slot) => `${slot.accountName || `#${slot.index}`}: ${slot.lastError || "probe failed"}`).join("; ")
          : "";
        return {
          action, trigger,
          status: detail.ok === false ? "error" : action === "rotate" && !detail.rotated ? "skipped" : detail.retried > 0 || detail.pausedSlots > 0 ? "warning" : "success",
          subscriptionId: detail.id, subscriptionName: detail.name,
          counts: detail,
          message: [detail.error || detail.note || retryErrors, ...(detail.probeErrors || [])].filter(Boolean).join("; "),
          changes: slotLogChanges(previous, current),
        };
      });
  if (result.ok === false && !entries.length && result.error) {
    entries.push({ action, trigger, status: "error", subscriptionId, subscriptionName: targets[0]?.name || "", message: result.error });
  }
  await appendSubscriptionLogs(magpieDir, entries.map((entry) => ({ ...entry, at: now, durationMs: Date.now() - started })), { now, subscriptions: [...before, ...after] });
  return result;
}

export function rotateClashSubscriptions(options = {}) {
  return loggedClashOperation("rotate", options, rotateClashSubscriptionsImpl);
}

async function rotateClashSubscriptionsImpl({
  magpieDir,
  subscriptionId = "",
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  now = Date.now(),
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。" };
  const allSubs = readClashSubscriptions(magpieDir);
  const targets = subscriptionId
    ? allSubs.filter((s) => s.id === subscriptionId)
    : allSubs;
  if (targets.length === 0) {
    return { ok: false, error: "当前没有已导入的 Clash 订阅。" };
  }

  const details = [];
  const updatesById = new Map();
  let rotatedSlots = 0;

  for (const sub of targets) {
    const healthyNodes = dedupeNodesByExitIp(
      (sub.nodes ?? []).filter((n) => n?.healthy && n?.bindingProxyRef),
    );
    if (healthyNodes.length === 0) {
      details.push({ id: sub.id, name: sub.name, rotated: 0, healthyCount: 0, note: "无可用节点" });
      continue;
    }
    const desiredSlots = Math.max(1, Number(sub.slotCount) || DEFAULT_SLOT_COUNT);
    const pausedSlots = (Array.isArray(sub.slots) ? sub.slots : []).filter(isPausedSlot);
    const activeSlots = Math.max(0, desiredSlots - pausedSlots.length);
    const activeCount = Math.min(activeSlots, healthyNodes.length);
    if (activeCount === 0) {
      details.push({
        id: sub.id,
        name: sub.name,
        rotated: 0,
        healthyCount: healthyNodes.length,
        paused: pausedSlots.length,
        note: pausedSlots.length > 0 ? "所有槽位已暂停，等待重试" : "无可用节点",
      });
      continue;
    }
    const currentCursor = Number.isInteger(sub.cursor) ? sub.cursor : 0;
    const step = healthyNodes.length > activeCount ? activeCount : 1;
    const nextCursor = healthyNodes.length > 1 ? (currentCursor + step) % healthyNodes.length : 0;
    const picked = selectNodesForRound(healthyNodes, activeCount, nextCursor);
    const applied = await applySlotsToMagpie({
      magpieDir,
      sub,
      pickedNodes: picked,
      pausedSlots,
      client,
      isMagpieHost,
      currentSlot,
      pruneExcess: true,
      pluginProviderId,
      now,
    });

    const updatedSub = {
      ...sub,
      cursor: nextCursor,
      slots: applied.slots,
      lastRotatedAt: now,
    };
    updatesById.set(sub.id, updatedSub);
    const activeAfter = applied.slots.filter((slot) => !isPausedSlot(slot));
    rotatedSlots += activeAfter.length;
    details.push({
      id: sub.id,
      name: sub.name,
      rotated: activeAfter.length,
      paused: applied.slots.length - activeAfter.length,
      removed: applied.removed,
      healthyCount: healthyNodes.length,
      cursor: nextCursor,
      sampleNodes: activeAfter.slice(0, 3).map((s) => s.nodeName),
    });
  }

  if (updatesById.size > 0) {
    await updateClashSubscriptionsFile(magpieDir, (subs) => ({
      subscriptions: subs.map((s) => updatesById.get(s.id) ?? s),
      value: null,
    }));
  }

  return {
    ok: true,
    rotatedSubs: updatesById.size,
    rotatedSlots,
    details,
  };
}

export function refreshClashSubscriptions(options = {}) {
  return loggedClashOperation("refresh", options, refreshClashSubscriptionsImpl);
}

async function refreshClashSubscriptionsImpl({
  magpieDir,
  subscriptionId = "",
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  signal,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeConcurrency = DEFAULT_PROBE_CONCURRENCY,
  probeNode = probeProxyNode,
  exitIpProbe,
  now = Date.now(),
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。" };
  const allSubs = readClashSubscriptions(magpieDir);
  const targets = subscriptionId
    ? allSubs.filter((s) => s.id === subscriptionId)
    : allSubs;
  if (targets.length === 0) {
    return { ok: false, error: "当前没有已导入的 Clash 订阅。" };
  }

  const probeTarget = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const updatesById = new Map();
  const details = [];

  for (const sub of targets) {
    try {
      const fetched = await fetchSubscriptionRecord(sub, { signal });
      const parsed = parseClashSubscription(fetched.text, {
        userinfoHeader: fetched.userinfoHeader,
      });
      const filtered = filterClashNodes(parsed.nodes, sub.filter);
      const probed = await probeProxyNodes(filtered, probeTarget, {
        timeoutMs: probeTimeoutMs,
        concurrency: probeConcurrency,
        signal,
        probeNode,
        ...(exitIpProbe ? { exitIpProbe } : {}),
      });
      const healthyNodes = probed
        .filter((n) => n.healthy)
        .sort((a, b) => (a.latencyMs || 99999) - (b.latencyMs || 99999));
      const distinctNodes = dedupeNodesByExitIp(healthyNodes);
      const unhealthyNodes = probed.filter((n) => !n.healthy);
      const probeErrors = unhealthyNodes.slice(0, 5).map((node) => `${node.name}: ${node.lastError || "probe failed"}`);

      if (healthyNodes.length === 0) {
        const errMsg = `刷新后无可用 HTTP/SOCKS5 节点（共检测 ${probed.length} 个）`;
        updatesById.set(sub.id, {
          ...sub,
          userinfo: parsed.userinfo.total || parsed.userinfo.expire ? parsed.userinfo : sub.userinfo,
          skippedNonHttpCount: parsed.skippedNonHttpCount,
          totalParsedCount: parsed.totalParsedCount,
          lastRefreshedAt: now,
          lastError: errMsg,
        });
        details.push({ id: sub.id, name: sub.name, ok: false, healthyCount: 0, probedCount: probed.length, error: errMsg, probeErrors });
        continue;
      }

      const desiredSlots = Math.max(1, Number(sub.slotCount) || DEFAULT_SLOT_COUNT);
      const nextCursor = Number.isInteger(sub.cursor)
        ? sub.cursor % Math.max(1, distinctNodes.length)
        : 0;
      const slotPlan = planSlotsAfterProbe({
        sub,
        probed,
        healthyNodes,
        desiredSlots,
        nextCursor,
        now,
      });
      const nextPortableSource = /^https?:\/\//i.test(sub.url) ? "" : portableClashSource(parsed.nodes);

      const draftSub = {
        ...sub,
        portableSource: nextPortableSource,
        configUpdatedAt: nextPortableSource !== (sub.portableSource || "") ? now : (Number(sub.configUpdatedAt) || 0),
        syncNeedsRefresh: false,
        userinfo: parsed.userinfo.total || parsed.userinfo.expire ? parsed.userinfo : sub.userinfo,
        skippedNonHttpCount: parsed.skippedNonHttpCount,
        totalParsedCount: parsed.totalParsedCount,
        nodes: [...healthyNodes, ...unhealthyNodes],
        cursor: nextCursor,
        lastRefreshedAt: now,
        lastRotatedAt: now,
        lastError: "",
      };

      const applied = await applySlotsToMagpie({
        magpieDir,
        sub: draftSub,
        pickedNodes: slotPlan.picked,
        assignments: slotPlan.assignments,
        pausedSlots: slotPlan.paused,
        client,
        isMagpieHost,
        currentSlot,
        pruneExcess: true,
        pluginProviderId,
        now,
      });
      draftSub.slots = applied.slots;
      updatesById.set(sub.id, draftSub);
      details.push({
        id: sub.id,
        name: sub.name,
        ok: true,
        healthyCount: healthyNodes.length,
        distinctCount: distinctNodes.length,
        probedCount: probed.length,
        activeSlots: applied.slots.filter((slot) => !isPausedSlot(slot)).length,
        pausedSlots: applied.slots.filter(isPausedSlot).length,
        removed: applied.removed,
        expire: draftSub.userinfo?.expire ?? 0,
        probeErrors,
      });
    } catch (error) {
      const errMsg = error?.message || "刷新订阅失败";
      updatesById.set(sub.id, {
        ...sub,
        lastRefreshedAt: now,
        lastError: errMsg,
      });
      details.push({ id: sub.id, name: sub.name, ok: false, healthyCount: 0, error: errMsg });
    }
  }

  if (updatesById.size > 0) {
    await updateClashSubscriptionsFile(magpieDir, (subs) => ({
      subscriptions: subs.map((s) => updatesById.get(s.id) ?? s),
      value: null,
    }));
  }

  return {
    ok: details.some((d) => d.ok),
    refreshedSubs: details.filter((d) => d.ok).length,
    totalSubs: details.length,
    details,
  };
}

async function resumePausedSlot({
  magpieDir,
  sub,
  slot,
  node,
  client,
  isMagpieHost,
  currentSlot,
  pluginProviderId,
  now,
}) {
  const auth = buildAccountAuth({
    accountName: slot.accountName,
    proxyId: node.proxyId,
    proxyRef: node.storedProxyRef,
    proxyName: node.name,
    source: "clash-subscription",
    extraMetadata: {
      clashSubId: sub.id,
      clashSubName: sub.name,
      clashSlotIndex: slot.index,
      clashNodeName: node.name,
      clashLatencyMs: node.latencyMs ?? 0,
      clashExitIp: node.exitIp ?? "",
      clashRotatedAt: now,
      clashExpire: sub.userinfo?.expire ?? 0,
    },
  });
  bindAccountProxies(
    magpieDir,
    [{ accountName: slot.accountName, proxyRef: node.bindingProxyRef }],
    pluginProviderId,
  );
  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: [{ slotKey: slot.slotKey, auth }],
  });
  return {
    ...slot,
    status: "active",
    attempts: 0,
    nextRetryAt: 0,
    lastError: "",
    lastProbeAt: now,
    assignedAt: now,
    nodeName: node.name,
    proxyId: node.proxyId,
    storedProxyRef: node.storedProxyRef,
    latencyMs: node.latencyMs ?? slot.latencyMs ?? 0,
    exitIp: node.exitIp || slot.exitIp || "",
  };
}

// Retry paused slots on their own backoff schedule. A pause is not deletion:
// the slot keeps its index, name, key and node, so a success restores the same
// account instead of reshuffling every other slot.
export function retryPausedClashSlots(options = {}) {
  return loggedClashOperation("retry", options, retryPausedClashSlotsImpl);
}

async function retryPausedClashSlotsImpl({
  magpieDir,
  subscriptionId = "",
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  signal,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeNode = probeProxyNode,
  dueOnly = true,
  now = Date.now(),
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。", resumed: 0, retried: 0 };
  const allSubs = readClashSubscriptions(magpieDir);
  const targets = subscriptionId ? allSubs.filter((s) => s.id === subscriptionId) : allSubs;
  const probeTarget = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const updates = new Map();
  const details = [];
  let resumed = 0;
  let retried = 0;

  for (const sub of targets) {
    const slots = Array.isArray(sub.slots) ? sub.slots : [];
    if (!slots.some(isPausedSlot)) continue;
    const nextSlots = [];
    let changed = false;
    let subResumed = 0;
    let subRetried = 0;

    for (const slot of slots) {
      if (!isPausedSlot(slot)) {
        nextSlots.push(slot);
        continue;
      }
      if (dueOnly && Number(slot.nextRetryAt) > now) {
        nextSlots.push(slot);
        continue;
      }
      const node =
        (sub.nodes ?? []).find((n) => n?.name === slot.nodeName) ??
        (sub.nodes ?? []).find((n) => n?.proxyId === slot.proxyId);
      if (!node?.bindingProxyRef) {
        nextSlots.push(pausedSlotMeta(slot, { attempts: (slot.attempts || 0) + 1, node, now }));
        changed = true;
        subRetried++;
        continue;
      }

      let probed;
      try {
        [probed] = await probeProxyNodes([node], probeTarget, {
          timeoutMs: probeTimeoutMs,
          concurrency: 1,
          signal,
          probeNode,
        });
      } catch (error) {
        probed = { ...node, healthy: false, lastError: error?.message || "probe failed" };
      }

      if (probed?.healthy) {
        try {
          nextSlots.push(
            await resumePausedSlot({
              magpieDir,
              sub,
              slot,
              node: probed,
              client,
              isMagpieHost,
              currentSlot,
              pluginProviderId,
              now,
            }),
          );
          changed = true;
          subResumed++;
          continue;
        } catch (error) {
          probed = { ...probed, healthy: false, lastError: error?.message || "恢复账号失败" };
        }
      }

      nextSlots.push(pausedSlotMeta(slot, { attempts: (slot.attempts || 0) + 1, node: probed, now }));
      changed = true;
      subRetried++;
    }

    if (changed) {
      updates.set(sub.id, { ...sub, slots: nextSlots });
      resumed += subResumed;
      retried += subRetried;
      details.push({
        id: sub.id,
        name: sub.name,
        resumed: subResumed,
        retried: subRetried,
      });
    }
  }

  if (updates.size > 0) {
    await updateClashSubscriptionsFile(magpieDir, (subs) => ({
      subscriptions: subs.map((s) => updates.get(s.id) ?? s),
      value: null,
    }));
  }

  return { ok: true, resumed, retried, details };
}

export function maintainDueClashSubscriptions(options = {}) {
  return loggedClashOperation("poll", options, maintainDueClashSubscriptionsImpl);
}

async function maintainDueClashSubscriptionsImpl({
  magpieDir,
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  pluginProviderId = "opencode-zen-free",
  now = Date.now(),
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeConcurrency = DEFAULT_PROBE_CONCURRENCY,
  probeNode = probeProxyNode,
  exitIpProbe,
}) {
  if (!magpieDir) return { refreshed: 0, rotated: 0, resumed: 0, retried: 0 };
  // Paused slots get their own retry schedule, independent of refresh/rotate:
  // a node that recovers between refreshes comes back without waiting hours.
  let retry = { resumed: 0, retried: 0 };
  let failed = 0;
  try {
    retry = await retryPausedClashSlots({
      magpieDir,
      baseURL,
      client,
      isMagpieHost,
      pluginProviderId,
      probeTimeoutMs,
      probeNode,
      dueOnly: true,
      trigger: "auto",
      now,
    });
  } catch {
    failed++;
    retry = { resumed: 0, retried: 0 };
  }
  const subs = readClashSubscriptions(magpieDir);
  let refreshed = 0;
  let rotated = 0;
  let skipped = 0;

  for (const sub of subs) {
    const refreshMs = (Number(sub.refreshEveryMin) || 0) * 60_000;
    const rotateMs = (Number(sub.rotateEveryMin) || 0) * 60_000;
    const lastRefresh = Number(sub.lastRefreshedAt) || 0;
    const lastRotate = Number(sub.lastRotatedAt) || 0;

    if ((sub.syncNeedsRefresh && now - lastRefresh >= 60_000) || (refreshMs > 0 && now - lastRefresh >= refreshMs)) {
      const res = await refreshClashSubscriptions({
        magpieDir,
        subscriptionId: sub.id,
        trigger: "auto",
        baseURL,
        client,
        isMagpieHost,
        pluginProviderId,
        probeTimeoutMs,
        probeConcurrency,
        probeNode,
        ...(exitIpProbe ? { exitIpProbe } : {}),
        now,
      });
      if (res.ok) refreshed++;
      else failed++;
    } else if (rotateMs > 0 && now - lastRotate >= rotateMs) {
      const res = await rotateClashSubscriptions({
        magpieDir,
        subscriptionId: sub.id,
        trigger: "auto",
        client,
        isMagpieHost,
        pluginProviderId,
        now,
      });
      if (res.ok && res.rotatedSlots > 0) rotated++;
      else skipped++;
    }
  }

  return { refreshed, rotated, resumed: retry.resumed || 0, retried: retry.retried || 0, failed, skipped };
}

// ---- Magpie Usage / Expiry / Traffic Formatting ----

function bytesToGB(bytes) {
  return Math.round((Number(bytes || 0) / (1024 ** 3)) * 100) / 100;
}

export function summarizeClashSubscription(sub, now = Date.now()) {
  const healthyCount = (sub?.nodes ?? []).filter((n) => n?.healthy).length;
  const totalCount = (sub?.nodes ?? []).length;
  const pausedCount = (sub?.slots ?? []).filter(isPausedSlot).length;
  const activeSlots = Array.isArray(sub?.slots) ? sub.slots.length - pausedCount : 0;
  const targetSlots = Number(sub?.slotCount) || activeSlots || DEFAULT_SLOT_COUNT;
  const rotateMin = Number(sub?.rotateEveryMin) || 0;
  const expire = Number(sub?.userinfo?.expire) || 0;
  const expireMs = expire > 0 ? expire * 1000 : 0;
  const expired = expireMs > 0 && expireMs <= now;
  const expireDate = expireMs > 0 ? new Date(expireMs).toISOString().slice(0, 10) : "";

  const totalBytes = Number(sub?.userinfo?.total) || 0;
  const usedBytes = (Number(sub?.userinfo?.upload) || 0) + (Number(sub?.userinfo?.download) || 0);
  const trafficZh =
    totalBytes > 0
      ? `剩余 ${Math.max(0, Math.round((bytesToGB(totalBytes) - bytesToGB(usedBytes)) * 100) / 100)}/${bytesToGB(totalBytes)} GB`
      : "";
  const trafficEn =
    totalBytes > 0
      ? `${Math.max(0, Math.round((bytesToGB(totalBytes) - bytesToGB(usedBytes)) * 100) / 100)}/${bytesToGB(totalBytes)} GB left`
      : "";

  const zhLabel = expired
    ? `[${sub.name}]（已到期 ${expireDate}）`
    : expireDate
      ? `[${sub.name}]（到期 ${expireDate}）`
      : `[${sub.name}]`;
  const enLabel = expired
    ? `[${sub.name}] (expired ${expireDate})`
    : expireDate
      ? `[${sub.name}] (exp ${expireDate})`
      : `[${sub.name}]`;

  const zhHint = [
    `槽位 ${activeSlots}/${targetSlots}`,
    pausedCount > 0 ? `暂停 ${pausedCount}` : "",
    `可用节点 ${healthyCount}/${totalCount}`,
    rotateMin > 0 ? `每 ${rotateMin}m 轮转` : "手动轮转",
    sub?.filter ? `过滤: ${sub.filter}` : "",
    trafficZh,
  ]
    .filter(Boolean)
    .join(" · ");

  const enHint = [
    `slots ${activeSlots}/${targetSlots}`,
    pausedCount > 0 ? `paused ${pausedCount}` : "",
    `healthy ${healthyCount}/${totalCount}`,
    rotateMin > 0 ? `rotate ${rotateMin}m` : "manual",
    sub?.filter ? `filter: ${sub.filter}` : "",
    trafficEn,
  ]
    .filter(Boolean)
    .join(" · ");

  return { enLabel, zhLabel, enHint, zhHint, expired, activeSlots, pausedCount, targetSlots, healthyCount, totalCount };
}

export function describeClashSubscriptionUsage(magpieDir, auth, now = Date.now()) {
  const subId = typeof auth?.metadata?.clashSubId === "string" ? auth.metadata.clashSubId.trim() : "";
  if (!subId) return null;

  const subs = readClashSubscriptions(magpieDir);
  const sub = subs.find((s) => s.id === subId);
  const slotIndex = Number(auth?.metadata?.clashSlotIndex) || 0;
  const accountName = authAccountName(auth);

  if (!sub) {
    const nodeName = auth?.metadata?.clashNodeName || auth?.metadata?.proxyName || "";
    const expire = Number(auth?.metadata?.clashExpire) || 0;
    return {
      // The provider's name is the card's head already; repeat the node, not it.
      plan: nodeName || "OpenCode Zen Free",
      ...(expire > 0 ? { until: new Date(expire * 1000).toISOString() } : {}),
    };
  }

  const slot =
    (Array.isArray(sub.slots) &&
      (sub.slots.find((s) => Number(s.index) === slotIndex) ??
        sub.slots.find((s) => s.accountName?.toLowerCase() === accountName.toLowerCase()))) ||
    null;

  const nodeName = slot?.nodeName || auth?.metadata?.clashNodeName || auth?.metadata?.proxyName || "";
  const latencyMs = Number(slot?.latencyMs ?? auth?.metadata?.clashLatencyMs ?? 0);
  const exitIp = String(slot?.exitIp || auth?.metadata?.clashExitIp || "");
  const healthyCount = (sub.nodes ?? []).filter((n) => n?.healthy).length;
  const totalCount = (sub.nodes ?? []).length;

  const expire = Number(sub.userinfo?.expire) || 0;
  const expireMs = expire > 0 ? expire * 1000 : 0;
  const expired = expireMs > 0 && expireMs <= now;
  const expireIso = expireMs > 0 ? new Date(expireMs).toISOString() : "";
  const expireDateText = expireIso ? expireIso.slice(0, 10) : "";

  const pausedCount = (sub.slots ?? []).filter(isPausedSlot).length;
  const planParts = [
    sub.name,
    nodeName ? (latencyMs > 0 ? `${nodeName} (${latencyMs}ms)` : nodeName) : "",
    exitIp ? `出口 ${exitIp}` : "",
    totalCount > 0 ? `可用 ${healthyCount}/${totalCount}` : "",
    pausedCount > 0 ? `暂停 ${pausedCount}（重试中）` : "",
    expired ? `订阅已到期 (${expireDateText})` : expireDateText ? `到期 ${expireDateText}` : "",
  ].filter(Boolean);

  const out = {
    plan: planParts.join(" · "),
  };
  if (expireIso) out.until = expireIso;

  const totalBytes = Number(sub.userinfo?.total) || 0;
  const usedBytes = (Number(sub.userinfo?.upload) || 0) + (Number(sub.userinfo?.download) || 0);
  if (totalBytes > 0) {
    const usedGB = bytesToGB(usedBytes);
    const totalGB = bytesToGB(totalBytes);
    const leftGB = Math.max(0, Math.round((totalGB - usedGB) * 100) / 100);
    const pct = Math.round((usedBytes / totalBytes) * 1000) / 10;
    out.balance = expired ? "已到期" : `剩余 ${leftGB} / ${totalGB} GB`;
    out.windows = [
      {
        name: "订阅流量",
        used: Math.max(0, pct),
        ...(expireIso ? { resetsAt: expireIso } : {}),
        display: `${usedGB} / ${totalGB} GB`,
        amount: usedGB,
        limit: totalGB,
        unit: "GB",
      },
    ];
  } else if (expired) {
    out.balance = "订阅已到期";
  }

  if (expired) {
    out.error = `Clash 订阅「${sub.name}」已于 ${expireIso.slice(0, 10)} 到期`;
  } else if (sub.lastError) {
    out.error = sub.lastError;
  }

  return out;
}
