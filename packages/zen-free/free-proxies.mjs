// Public free-proxy lists, and the accounts built from them.
//
// Zen's free tier meters the egress address, so a public list is only useful
// after it has been probed against Zen and spread over distinct addresses.
// This module keeps the source list (fast lists that change every few minutes,
// slow ones that change daily), a per-source circuit breaker, and the importer
// that turns surviving nodes into slot accounts.
//
// Free proxies are a fallback, never a main source: their addresses are shared
// with everyone else using the list, so most of them are already spent. They
// are imported on request, and every slot they fill can be rotated away.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { probeProxyNode, probeProxyNodes } from "./clash-subscriptions.mjs";
import {
  allocateAccountName,
  allocateSlotKey,
  bindAccountProxies,
  buildAccountAuth,
  persistExtraAccounts,
  readJsonFileForRead,
  readZenFreeAccounts,
  removeAccountsFromMagpie,
  unbindAccountProxies,
  withFileLock,
  writeJsonDurableWithBackup,
} from "./magpie-proxies.mjs";

const POOL_FILE = "zen-free-free-pool.json";
const SOURCE_STATE_FILE = "zen-free-sources.json";
const MAX_SLOT_COUNT = 20;
const DEFAULT_SLOT_COUNT = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CANDIDATES = 150;
const FAIL_THRESHOLD = 3;
const DISABLE_THRESHOLD = 5;
const COOLDOWN_MIN = 30;
// A scheduled rebuild kills dead nodes and picks up new ones; 6h is a middle
// ground between "the lists moved" and "stop probing 150 candidates so often".
export const DEFAULT_REFRESH_EVERY_MIN = 360;
const MAX_REFRESH_EVERY_MIN = 10080;

// Lists that change every few minutes: cheap to fetch, best for topping up.
export const FAST_SOURCES = [
  { url: "https://raw.githubusercontent.com/ProxyScraper/ProxyScraper/main/http.txt", protocol: "http" },
  { url: "https://raw.githubusercontent.com/ProxyScraper/ProxyScraper/main/socks5.txt", protocol: "socks5" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt", protocol: "http" },
  { url: "https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt", protocol: "http" },
  { url: "https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/sunny9577/proxy-scraper/generated/http_proxies.txt", protocol: "http" },
  { url: "https://cdn.jsdelivr.net/gh/sunny9577/proxy-scraper/generated/socks5_proxies.txt", protocol: "socks5" },
];

// Daily lists, larger and slower to change.
export const SLOW_SOURCES = [
  { url: "https://raw.githubusercontent.com/TheSpeedX/SOCKS-List/master/http.txt", protocol: "http" },
  { url: "https://raw.githubusercontent.com/TheSpeedX/SOCKS-List/master/socks5.txt", protocol: "socks5" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/databay-labs/free-proxy-list/http.txt", protocol: "http" },
  { url: "https://cdn.jsdelivr.net/gh/databay-labs/free-proxy-list/socks5.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/Anonym0usWork1221/Free-Proxies/proxy_files/http_proxies.txt", protocol: "http" },
  { url: "https://cdn.jsdelivr.net/gh/Anonym0usWork1221/Free-Proxies/proxy_files/socks5_proxies.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/ALIILAPRO/Proxy/http.txt", protocol: "http" },
  { url: "https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list/http.txt", protocol: "http" },
  { url: "https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list/socks5.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/hookzof/socks5_list/proxy.txt", protocol: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/proxy4parsing/proxy-list/http.txt", protocol: "http" },
];

export const FREE_SOURCES = [...FAST_SOURCES, ...SLOW_SOURCES];

export function sourcesForScope(scope) {
  const wanted = String(scope ?? "fast").trim().toLowerCase();
  if (wanted === "all") return FREE_SOURCES;
  if (wanted === "slow") return SLOW_SOURCES;
  return FAST_SOURCES;
}

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampInt(raw, fallback, min, max) {
  // "" is what an unanswered optional prompt becomes, and Number("") is 0 —
  // that must mean "use the default", not "zero".
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const n = Number(text);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

// "1.2.3.4:8080", "http://1.2.3.4:8080", "socks5://1.2.3.4:1080" — one per line,
// comments and blanks skipped. A socks4 list is read as socks5: the transport
// speaks SOCKS5 only, and a SOCKS4 server that does not answer as one is
// dropped by the probe rather than trusted.
export function parseFreeProxyList(text, { protocol = "http" } = {}) {
  const out = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    let scheme = protocol;
    let address = line;
    const schemeMatch = /^([a-z0-9]+):\/\/(.+)$/i.exec(line);
    if (schemeMatch) {
      scheme = schemeMatch[1].toLowerCase();
      address = schemeMatch[2];
    }
    if (scheme === "socks4" || scheme === "socks4a") scheme = "socks5";
    if (!["http", "https", "socks5", "socks5h"].includes(scheme)) continue;
    const parts = address.split(":");
    if (parts.length !== 2) continue;
    const [host, portRaw] = parts;
    const port = Number(portRaw);
    if (!host || !/^\d+$/.test(portRaw) || port <= 0 || port > 65535) continue;
    if (!/^[A-Za-z0-9.-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) continue;
    out.push({ host, port, protocol: scheme === "socks5h" ? "socks5" : scheme, ref: `${scheme}://${host}:${port}` });
  }
  return out;
}

export function sourceStatePath(magpieDir) {
  return join(magpieDir, SOURCE_STATE_FILE);
}

export function readSourceState(magpieDir) {
  if (!magpieDir) return { version: 1, sources: {} };
  const { data } = readJsonFileForRead(sourceStatePath(magpieDir));
  if (!isObjectRecord(data) || !isObjectRecord(data.sources)) return { version: 1, sources: {} };
  return data;
}

export function sourceUsable(state, url, now = Date.now()) {
  const entry = state?.sources?.[url];
  if (!isObjectRecord(entry)) return true;
  const disabledUntil = Number(entry.disabledUntil) || 0;
  return disabledUntil <= now;
}

async function updateSourceState(magpieDir, mutator) {
  if (!magpieDir) return undefined;
  const filePath = sourceStatePath(magpieDir);
  return withFileLock(`${filePath}.lock`, async () => {
    const state = readSourceState(magpieDir);
    const result = await mutator(state);
    if (!result?.changed) return result?.value;
    writeJsonDurableWithBackup(filePath, { version: 1, sources: result.sources ?? state.sources });
    return result.value;
  });
}

export function recordSourceSuccess(magpieDir, url, now = Date.now()) {
  return updateSourceState(magpieDir, (state) => {
    const prev = isObjectRecord(state.sources[url]) ? state.sources[url] : {};
    return {
      changed: true,
      sources: { ...state.sources, [url]: { ...prev, fails: 0, lastOkAt: now, disabledUntil: 0 } },
      value: true,
    };
  });
}

// A list that keeps failing is dropped for a while instead of being tried on
// every refill: the sources are third-party raw files, and some of them rot.
export function recordSourceFail(magpieDir, url, now = Date.now()) {
  return updateSourceState(magpieDir, (state) => {
    const prev = isObjectRecord(state.sources[url]) ? state.sources[url] : {};
    const fails = (Number(prev.fails) || 0) + 1;
    const disabledUntil =
      fails >= DISABLE_THRESHOLD ? now + COOLDOWN_MIN * 60_000 : Number(prev.disabledUntil) || 0;
    return {
      changed: true,
      sources: { ...state.sources, [url]: { ...prev, fails, lastFailAt: now, disabledUntil } },
      value: { fails, disabledUntil, degraded: fails >= FAIL_THRESHOLD },
    };
  });
}

async function fetchText(url, { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, signal, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  const response = await doFetch(url, {
    signal,
    redirect: "follow",
    headers: { "user-agent": "opencode-zen-free/1.0" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.text();
}

// Fetch every usable source, dedupe by address, and stop at `maxCandidates`
// so a probe run stays bounded however large the lists are that day.
export async function collectFreeCandidates({
  magpieDir,
  scope = "fast",
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  concurrency = 6,
  signal,
  fetchImpl,
  now = Date.now(),
} = {}) {
  const state = readSourceState(magpieDir);
  const sources = sourcesForScope(scope);
  const usable = sources.filter((source) => sourceUsable(state, source.url, now));
  const skipped = sources.length - usable.length;
  const seen = new Set();
  const candidates = [];
  const results = { ok: 0, failed: 0, disabled: skipped };
  let cursor = 0;

  async function worker() {
    while (cursor < usable.length) {
      if (signal?.aborted) return;
      if (candidates.length >= maxCandidates) return;
      const source = usable[cursor++];
      try {
        const text = await fetchText(source.url, { timeoutMs, signal, fetchImpl });
        const parsed = parseFreeProxyList(text, { protocol: source.protocol });
        results.ok++;
        await recordSourceSuccess(magpieDir, source.url, now);
        for (const item of parsed) {
          if (candidates.length >= maxCandidates) break;
          if (seen.has(item.ref)) continue;
          seen.add(item.ref);
          candidates.push({ ...item, source: source.url });
        }
      } catch (error) {
        results.failed++;
        await recordSourceFail(magpieDir, source.url, now);
        if (process.env.ZEN_FREE_DEBUG) {
          console.error("free source failed", source.url, error?.message);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, usable.length)) }, () => worker()));
  return { candidates, results, skippedSources: skipped };
}

function freePoolPath(magpieDir) {
  return join(magpieDir, POOL_FILE);
}

export function readFreePool(magpieDir) {
  if (!magpieDir) return { version: 1, pool: undefined };
  const { data } = readJsonFileForRead(freePoolPath(magpieDir));
  if (!isObjectRecord(data)) return { version: 1, pool: undefined };
  return data;
}

async function writeFreePool(magpieDir, pool) {
  if (!magpieDir) return;
  const filePath = freePoolPath(magpieDir);
  await withFileLock(`${filePath}.lock`, async () => {
    writeJsonDurableWithBackup(filePath, { version: 1, pool });
  });
}

// A failed rebuild keeps the slots that still work and only records why the
// attempt failed, so the card and the doctor can say it instead of looking
// like a pool that was never built.
async function recordFreePoolFailure(
  magpieDir,
  { error, scope, slotCount, maxCandidates, refreshEveryMin, now = Date.now() },
) {
  if (!magpieDir) return undefined;
  const existing = readFreePool(magpieDir).pool;
  const next = {
    ...(existing ?? {}),
    scope: String(existing?.scope ?? scope ?? "fast"),
    slotCount: existing?.slotCount ?? clampInt(slotCount, DEFAULT_SLOT_COUNT, 1, MAX_SLOT_COUNT),
    maxCandidates: existing?.maxCandidates ?? clampInt(maxCandidates, DEFAULT_MAX_CANDIDATES, 1, 500),
    refreshEveryMin:
      existing?.refreshEveryMin ??
      clampInt(refreshEveryMin, DEFAULT_REFRESH_EVERY_MIN, 0, MAX_REFRESH_EVERY_MIN),
    slots: Array.isArray(existing?.slots) ? existing.slots : [],
    sources: existing?.sources ?? {},
    lastBuiltAt: Number(existing?.lastBuiltAt) || 0,
    lastAttemptAt: now,
    lastError: String(error ?? "免费代理池重建失败"),
  };
  await writeFreePool(magpieDir, next);
  return next;
}

// When the next scheduled rebuild is due. A failed attempt counts as an
// attempt so a pool whose sources are all down waits one interval instead of
// retrying on every host tick.
export function freePoolDue(pool, now = Date.now()) {
  if (!pool) return false;
  const everyMin = Number(pool.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN) || 0;
  if (everyMin <= 0) return false;
  const last = Number(pool.lastAttemptAt) || Number(pool.lastBuiltAt) || 0;
  if (!last) return true;
  return now - last >= everyMin * 60_000;
}

// A read-only snapshot for the card line and the doctor report.
export function freePoolStatus(magpieDir, now = Date.now()) {
  const pool = readFreePool(magpieDir).pool;
  if (!pool) return { exists: false };
  const slots = Array.isArray(pool.slots) ? pool.slots : [];
  const addresses = slots
    .map((slot) => String(slot?.exitIp ?? "").trim())
    .filter(Boolean);
  const everyMin = Number(pool.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN) || 0;
  const lastBuiltAt = Number(pool.lastBuiltAt) || 0;
  const lastAttemptAt = Number(pool.lastAttemptAt) || lastBuiltAt;
  const dueAt = everyMin > 0 && lastAttemptAt ? lastAttemptAt + everyMin * 60_000 : 0;
  const sources = pool.sources ?? {};
  const state = readSourceState(magpieDir);
  const entries = Object.entries(state.sources ?? {});
  const disabled = entries.filter(([, entry]) => Number(entry?.disabledUntil) > now);
  const degraded = entries.filter(
    ([, entry]) =>
      Number(entry?.fails) >= FAIL_THRESHOLD && Number(entry?.disabledUntil) <= now,
  );
  return {
    exists: true,
    scope: String(pool.scope ?? "fast"),
    slotCount: Number(pool.slotCount) || 0,
    slots: slots.length,
    distinctAddresses: new Set(addresses).size,
    unknownAddresses: slots.length - addresses.length,
    refreshEveryMin: everyMin,
    lastBuiltAt,
    lastAttemptAt,
    dueAt,
    due: dueAt > 0 && now >= dueAt,
    stale: everyMin > 0 && lastBuiltAt > 0 && now - lastBuiltAt > everyMin * 60_000 * 2,
    lastError: String(pool.lastError ?? ""),
    sources: {
      ok: Number(sources.ok) || 0,
      failed: Number(sources.failed) || 0,
      disabled: Number(sources.disabled) || 0,
    },
    sourceBreaker: {
      tracked: entries.length,
      disabled: disabled.length,
      degraded: degraded.length,
      nextRetryAt: disabled.length
        ? Math.min(...disabled.map(([, entry]) => Number(entry?.disabledUntil) || 0))
        : 0,
    },
  };
}

function slotAccountName(index, total) {
  const width = total >= 100 ? 3 : 2;
  return `[Free] #${String(index).padStart(width, "0")}`;
}

// Bind already-probed nodes to slot accounts named [Free] #NN, reusing the
// slot a rebuild already created instead of piling up new accounts.
export async function applyFreePoolSlots({
  magpieDir,
  nodes,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  returnPrimary = false,
  now = Date.now(),
}) {
  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const poolAccounts = existing
    .filter((item) => item.auth?.metadata?.source === "free-pool")
    .sort(
      (a, b) =>
        (Number(a.auth?.metadata?.freePoolSlot) || 0) - (Number(b.auth?.metadata?.freePoolSlot) || 0),
    );
  const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));
  const usedSlots = new Set(existing.map((item) => item.slotKey));
  const total = nodes.length;
  const byIndex = new Map(poolAccounts.map((item, idx) => [Number(item.auth?.metadata?.freePoolSlot) || idx + 1, item]));

  const plan = [];
  const slots = [];
  const staleNames = [];

  for (let i = 0; i < nodes.length; i++) {
    const slotIndex = i + 1;
    const node = nodes[i];
    const match = byIndex.get(slotIndex);
    const desiredName = slotAccountName(slotIndex, total);
    const accountName = match?.accountName
      ? match.accountName
      : allocateAccountName(desiredName, usedLowerNames, "free");
    const slotKey =
      match?.slotKey ||
      allocateSlotKey(pluginProviderId, usedSlots, currentSlot, `free${String(slotIndex).padStart(2, "0")}`);
    usedSlots.add(slotKey);

    const auth = buildAccountAuth({
      accountName,
      proxyId: node.proxyId ?? "",
      proxyRef: node.storedProxyRef ?? node.bindingProxyRef,
      proxyName: node.name,
      source: "free-pool",
      extraMetadata: {
        freePoolSlot: slotIndex,
        freePoolSource: node.source ?? "",
        freePoolExitIp: node.exitIp ?? "",
        freePoolLatencyMs: node.latencyMs ?? 0,
        freePoolBuiltAt: now,
      },
    });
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
    slots.push({
      index: slotIndex,
      slotKey,
      accountName,
      nodeName: node.name,
      storedProxyRef: node.storedProxyRef ?? node.bindingProxyRef,
      exitIp: node.exitIp ?? "",
      latencyMs: node.latencyMs ?? 0,
      assignedAt: now,
    });
  }

  // A rebuild with fewer usable nodes releases the slots it no longer fills.
  const staleSlotKeys = [];
  for (const [slotIndex, item] of byIndex) {
    if (slotIndex <= total) continue;
    staleSlotKeys.push(item.slotKey);
    if (item.accountName) staleNames.push(item.accountName);
    plan.push({ status: "stale", slotKey: item.slotKey, accountName: item.accountName });
  }
  const activeLower = new Set(plan.filter((p) => p.status !== "stale").map((p) => p.accountName.toLowerCase()));
  const namesToUnbind = staleNames.filter((name) => name && !activeLower.has(name.toLowerCase()));
  if (namesToUnbind.length > 0) unbindAccountProxies(magpieDir, namesToUnbind, pluginProviderId);
  if (staleSlotKeys.length > 0) {
    await removeAccountsFromMagpie({
      magpieDir,
      client,
      isMagpieHost,
      pluginProviderId,
      currentSlot,
      slotKeys: staleSlotKeys,
    });
  }

  bindAccountProxies(
    magpieDir,
    plan
      .filter((item) => item.status !== "stale")
      .map((item) => ({ accountName: item.accountName, proxyRef: item.bindingProxyRef })),
    pluginProviderId,
  );

  const primary = returnPrimary ? plan.find((item) => item.status === "added") ?? plan[0] : null;
  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: plan.filter((item) => item.status !== "stale" && (!primary || item !== primary)),
  });

  return { plan, primary, slots, removed: staleSlotKeys.length };
}

// Fetch, probe, rank, and import in one go. Probing is injected so the caller
// controls the target (the models endpoint this account will talk to) and the
// tests stay offline.
export async function importFreeProxyPool({
  magpieDir,
  scope = "fast",
  slotCount = DEFAULT_SLOT_COUNT,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  refreshEveryMin,
  baseURL = "https://opencode.ai/inference/v1",
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "opencode-zen-free",
  returnPrimary = false,
  signal,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  probeTimeoutMs = 5_000,
  probeConcurrency = 8,
  fetchImpl,
  probeNode = probeProxyNode,
  exitIpProbe,
  now = Date.now(),
} = {}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录，无法保存免费代理池。" };
  const wanted = clampInt(slotCount, DEFAULT_SLOT_COUNT, 1, MAX_SLOT_COUNT);
  const nextRefreshMin = clampInt(
    refreshEveryMin,
    readFreePool(magpieDir).pool?.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN,
    0,
    MAX_REFRESH_EVERY_MIN,
  );

  const collected = await collectFreeCandidates({
    magpieDir,
    scope,
    maxCandidates: clampInt(maxCandidates, DEFAULT_MAX_CANDIDATES, wanted, 500),
    timeoutMs: fetchTimeoutMs,
    signal,
    fetchImpl,
    now,
  });
  if (collected.candidates.length === 0) {
    const error = `未能从公开代理列表取到任何节点（成功 ${collected.results.ok} 个源，失败 ${collected.results.failed} 个源，跳过已禁用 ${collected.skippedSources} 个源）。`;
    await recordFreePoolFailure(magpieDir, {
      error,
      scope,
      slotCount: wanted,
      maxCandidates,
      refreshEveryMin: nextRefreshMin,
      now,
    });
    return {
      ok: false,
      error,
      sources: collected.results,
    };
  }

  const probeTarget = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const probed = await probeProxyNodes(
    collected.candidates.map((item) => ({
      name: `${item.host}:${item.port}`,
      bindingProxyRef: item.ref,
      source: item.source,
    })),
    probeTarget,
    { timeoutMs: probeTimeoutMs, concurrency: probeConcurrency, signal, probeNode, ...(exitIpProbe ? { exitIpProbe } : {}) },
  );

  const healthy = probed
    .filter((node) => node.healthy)
    .sort((a, b) => (a.latencyMs || 99999) - (b.latencyMs || 99999));
  // The same allowance rule as a Clash subscription: one slot per egress
  // address, unknown addresses kept.
  const distinct = [];
  const seenIp = new Set();
  for (const node of healthy) {
    const ip = typeof node.exitIp === "string" ? node.exitIp.trim() : "";
    if (ip) {
      if (seenIp.has(ip)) continue;
      seenIp.add(ip);
    }
    distinct.push(node);
    if (distinct.length >= wanted) break;
  }
  if (distinct.length === 0) {
    const error = `已从公开列表取到 ${collected.candidates.length} 个候选节点，但均未能连通 OpenCode Zen。`;
    await recordFreePoolFailure(magpieDir, {
      error,
      scope,
      slotCount: wanted,
      maxCandidates,
      refreshEveryMin: nextRefreshMin,
      now,
    });
    return {
      ok: false,
      error,
      sources: collected.results,
      probedCount: probed.length,
    };
  }

  const applied = await applyFreePoolSlots({
    magpieDir,
    nodes: distinct,
    client,
    isMagpieHost,
    currentSlot,
    pluginProviderId,
    returnPrimary,
    now,
  });

  const pool = {
    scope: String(scope ?? "fast"),
    slotCount: wanted,
    maxCandidates,
    refreshEveryMin: nextRefreshMin,
    slots: applied.slots,
    sources: collected.results,
    healthyCount: healthy.length,
    probedCount: probed.length,
    candidateCount: collected.candidates.length,
    lastBuiltAt: now,
    lastAttemptAt: now,
    lastError: "",
  };
  await writeFreePool(magpieDir, pool);

  return {
    ok: true,
    pool,
    plan: applied.plan,
    primary: applied.primary,
    slots: applied.slots,
    removed: applied.removed,
    healthyCount: healthy.length,
    distinctCount: distinct.length,
    probedCount: probed.length,
    candidateCount: collected.candidates.length,
    sources: collected.results,
  };
}

export function poolFingerprint(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 8);
}

// Called by the host's timer: rebuild only when the saved interval says so,
// with the parameters the pool was created with.
export async function maintainFreePool({ magpieDir, now = Date.now(), ...rest } = {}) {
  if (!magpieDir) return { ok: true, skipped: "no-magpie-dir" };
  const pool = readFreePool(magpieDir).pool;
  if (!pool) return { ok: true, skipped: "no-pool" };
  if (!freePoolDue(pool, now)) {
    return { ok: true, skipped: "not-due", dueAt: Number(pool.lastAttemptAt) + Number(pool.refreshEveryMin ?? DEFAULT_REFRESH_EVERY_MIN) * 60_000 };
  }
  return importFreeProxyPool({
    magpieDir,
    scope: pool.scope,
    slotCount: pool.slotCount,
    maxCandidates: pool.maxCandidates,
    refreshEveryMin: pool.refreshEveryMin,
    now,
    ...rest,
  });
}
