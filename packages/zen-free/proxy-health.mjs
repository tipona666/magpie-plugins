// Per-account free-tier limit tracking and exit-IP discovery.
//
// Zen's free tier meters by the address the request leaves from, not by the
// account: two Clash nodes behind one egress IP draw on one allowance, and a
// slot that was answered 429 stays spent until the address's day rolls over.
// Two facts therefore have to outlive a single request:
//
//   * which egress IP each slot actually leaves from (so slots can be spread
//     over distinct allowances instead of piling up on one),
//   * when a slot was answered 429 (so it is not picked again until the
//     allowance resets).
//
// Both live in zen-free-health.json, 0600, next to the other plugin state and
// never in Magpie's settings.json or providers.json.

import { join } from "node:path";
import { httpRequestViaProxy } from "./clash-subscriptions.mjs";
import {
  readJsonFileForRead,
  withFileLock,
  writeJsonDurableWithBackup,
} from "./magpie-proxies.mjs";

export const HEALTH_FILE = "zen-free-health.json";
export const DEFAULT_EXIT_IP_URL = "https://cloudflare.com/cdn-cgi/trace";
const MAX_ENTRIES = 500;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_EXIT_IP_TIMEOUT_MS = 4_000;

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) ?? "").trim();
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value ?? "").trim();
  }
  return "";
}

// The next 00:00 UTC, when a free-tier day resets (LIMIT_NOTE in provider.mjs
// says exactly that to anyone who reads the 429).
export function nextUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0);
}

// Retry-After is either delta-seconds or an HTTP date. Both become an absolute
// timestamp; anything unreadable becomes 0 so the caller can fall back.
export function parseRetryAfter(value, now = Date.now()) {
  const raw = String(value ?? "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return seconds > 0 ? now + seconds * 1000 : 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > now ? parsed : 0;
}

// The moment a 429 stops applying. Retry-After wins when Zen sends one; the
// free tier's own reply says the allowance comes back at 00:00 UTC, and that
// is what a 429 without the header means here.
export function limitResetAt(status, headers, now = Date.now()) {
  if (Number(status) !== 429) return 0;
  const fromHeader = parseRetryAfter(headerValue(headers, "retry-after"), now);
  return fromHeader || nextUtcMidnight(now);
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

function looksLikeIp(value) {
  const text = String(value ?? "").trim();
  if (IPV4.test(text)) return text.split(".").every((part) => Number(part) <= 255);
  return text.includes(":") && IPV6.test(text) && text.length >= 3;
}

// cloudflare's /cdn-cgi/trace answers "fl=…\nip=1.2.3.4\n…"; ipify answers plain
// text or JSON. All three shapes are read here so the endpoint can be swapped.
export function parseExitIp(payload) {
  const text = String(payload ?? "").trim();
  if (!text) return "";
  const trace = /^ip=(\S+)$/m.exec(text);
  if (trace && looksLikeIp(trace[1])) return trace[1];
  const json = /"ip"\s*:\s*"([^"]+)"/.exec(text);
  if (json && looksLikeIp(json[1])) return json[1];
  if (looksLikeIp(text)) return text;
  return "";
}

// Which address this proxy leaves from, asked through the proxy itself.
export async function probeExitIp(
  bindingProxyRef,
  {
    url = DEFAULT_EXIT_IP_URL,
    timeoutMs = DEFAULT_EXIT_IP_TIMEOUT_MS,
    signal,
    request = httpRequestViaProxy,
  } = {},
) {
  if (signal?.aborted) return { ok: false, ip: "", latencyMs: 0, error: "aborted" };
  const startedAt = Date.now();
  try {
    const response = await request(bindingProxyRef, url, {
      timeoutMs,
      signal,
      headers: { Accept: "text/plain, application/json" },
      maxBodyBytes: 16 * 1024,
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const ip = parseExitIp(response.body);
    if (!ip) throw new Error("no exit ip in response");
    return { ok: true, ip, latencyMs: Math.max(1, Date.now() - startedAt) };
  } catch (error) {
    return {
      ok: false,
      ip: "",
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: error?.message || "exit ip probe failed",
    };
  }
}

export function healthFilePath(magpieDir) {
  return join(magpieDir, HEALTH_FILE);
}

export function readHealth(magpieDir) {
  if (!magpieDir) return { version: 1, accounts: {} };
  const { data } = readJsonFileForRead(healthFilePath(magpieDir));
  if (!isObjectRecord(data) || !isObjectRecord(data.accounts)) return { version: 1, accounts: {} };
  return data;
}

export function accountHealth(health, scope) {
  const key = String(scope ?? "").trim();
  if (!key) return undefined;
  const entry = health?.accounts?.[key];
  return isObjectRecord(entry) ? entry : undefined;
}

export function isCooling(entry, now = Date.now()) {
  const until = Number(entry?.coolingUntil) || 0;
  return until > now;
}

// "429 cooldown until 05:00 UTC (42m left)" — the card line for a spent
// allowance. The Chinese forms are next to it because the host picks by
// locale.
export function cooldownText(entry, now = Date.now()) {
  const until = Number(entry?.coolingUntil) || 0;
  if (until <= now) return "";
  const iso = new Date(until).toISOString();
  const minutes = Math.max(1, Math.round((until - now) / 60_000));
  const span = minutes >= 120 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
  return `429 cooldown until ${iso.slice(11, 16)} UTC (${span} left)`;
}

export function cooldownTextZh(entry, now = Date.now()) {
  const until = Number(entry?.coolingUntil) || 0;
  if (until <= now) return "";
  const iso = new Date(until).toISOString();
  const minutes = Math.max(1, Math.round((until - now) / 60_000));
  const span = minutes >= 120 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
  return `429 冷却至 ${iso.slice(11, 16)} UTC（剩 ${span}）`;
}

export function coolingScopes(health, now = Date.now()) {
  const scopes = [];
  for (const [scope, entry] of Object.entries(health?.accounts ?? {})) {
    if (isCooling(entry, now)) scopes.push(scope);
  }
  return scopes;
}

function pruneAccounts(accounts, now) {
  const entries = Object.entries(accounts)
    .filter(([, entry]) => isObjectRecord(entry))
    .sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
    .slice(0, MAX_ENTRIES);
  const kept = {};
  for (const [scope, entry] of entries) {
    const updatedAt = Number(entry.updatedAt) || 0;
    if (updatedAt && now - updatedAt > KEEP_MS && !isCooling(entry, now)) continue;
    kept[scope] = entry;
  }
  return kept;
}

async function updateHealth(magpieDir, mutator) {
  const filePath = healthFilePath(magpieDir);
  return withFileLock(`${filePath}.lock`, async () => {
    const file = readHealth(magpieDir);
    const result = await mutator(file);
    if (!result?.changed) return result?.value;
    const now = result.now ?? Date.now();
    writeJsonDurableWithBackup(filePath, {
      version: 1,
      accounts: pruneAccounts(result.accounts ?? file.accounts, now),
    });
    return result.value;
  });
}

// Record a 429 for this account: how many times, and until when it is spent.
// The reply's body is not read here (the request path still needs it), so the
// decision is made from the status and Retry-After alone.
export async function noteAccountLimit(
  magpieDir,
  { scope, accountName = "", subId = "", status = 429, headers, now = Date.now() } = {},
) {
  const key = String(scope ?? "").trim();
  if (!magpieDir || !key) return undefined;
  const coolingUntil = limitResetAt(status, headers, now);
  if (!coolingUntil) return undefined;
  return updateHealth(magpieDir, (file) => {
    const prev = accountHealth(file, key) ?? {};
    const entry = {
      ...prev,
      accountName: String(accountName || prev.accountName || ""),
      subId: String(subId || prev.subId || ""),
      limitHits: (Number(prev.limitHits) || 0) + 1,
      lastLimitAt: now,
      coolingUntil: Math.max(Number(prev.coolingUntil) || 0, coolingUntil),
      updatedAt: now,
    };
    return { changed: true, accounts: { ...file.accounts, [key]: entry }, value: entry, now };
  });
}

// A served request means the allowance is back early, or the slot moved to an
// address that still has one: the cooling record is no longer true.
export async function noteAccountSuccess(magpieDir, { scope, now = Date.now() } = {}) {
  const key = String(scope ?? "").trim();
  if (!magpieDir || !key) return undefined;
  return updateHealth(magpieDir, (file) => {
    const prev = accountHealth(file, key);
    if (!prev || !isCooling(prev, now)) return { changed: false, value: prev };
    const entry = { ...prev, coolingUntil: 0, recoveredAt: now, updatedAt: now };
    return { changed: true, accounts: { ...file.accounts, [key]: entry }, value: entry, now };
  });
}

export function forgetAccountHealth(magpieDir, scopes = []) {
  const keys = scopes.map((scope) => String(scope ?? "").trim()).filter(Boolean);
  if (!magpieDir || keys.length === 0) return Promise.resolve(0);
  return updateHealth(magpieDir, (file) => {
    const kept = { ...file.accounts };
    let removed = 0;
    for (const key of keys) {
      if (Object.hasOwn(kept, key)) {
        delete kept[key];
        removed++;
      }
    }
    if (removed === 0) return { changed: false, value: 0 };
    return { changed: true, accounts: kept, value: removed, now: Date.now() };
  });
}

export function summarizeHealth(magpieDir, now = Date.now()) {
  const health = readHealth(magpieDir);
  const accounts = Object.entries(health.accounts ?? {}).map(([scope, entry]) => ({
    scope,
    accountName: String(entry?.accountName ?? ""),
    subId: String(entry?.subId ?? ""),
    limitHits: Number(entry?.limitHits) || 0,
    lastLimitAt: Number(entry?.lastLimitAt) || 0,
    coolingUntil: Number(entry?.coolingUntil) || 0,
    cooling: isCooling(entry, now),
    updatedAt: Number(entry?.updatedAt) || 0,
  }));
  return {
    accounts,
    cooling: accounts.filter((item) => item.cooling).length,
    limited: accounts.filter((item) => item.limitHits > 0).length,
  };
}
