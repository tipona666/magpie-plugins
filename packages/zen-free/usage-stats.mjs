// Today's token use, read from the usage log Magpie already keeps.
//
// The plugin does not proxy these requests itself, so the only local record of
// what an account served is Magpie's own usage.jsonl. We read it without
// writing anything, aggregate the figures for the current local day, and turn
// them into text-only card windows. Prompts and responses are never part of the
// log and are never read here.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

// usage.jsonl is append-only. Today's lines live at the end, so a large file
// only needs its tail; 8 MiB is far more than a normal day and keeps a card
// refresh from reading a multi-hundred-megabyte history.
const TAIL_BYTES = 8 * 1024 * 1024;
const CACHE_MS = 15_000;

let cache;

export function clearUsageStatsCache() {
  cache = undefined;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function dayKey(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function nextMidnight(now) {
  const d = new Date(now);
  d.setHours(24, 0, 0, 0);
  return d.toISOString();
}

function tokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function formatTokens(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    if (k < 999.5) return `${k.toFixed(k < 100 ? 1 : 0).replace(/\.0$/, "")}k`;
  }
  const m = n / 1_000_000;
  return `${m.toFixed(m < 10 ? 2 : m < 100 ? 1 : 0).replace(/\.0+$/, "")}M`;
}

function blankStats(accountName) {
  return {
    accountName,
    total: { in: 0, out: 0, cache: 0, total: 0 },
    models: [],
  };
}

function readTail(path, size) {
  if (size <= TAIL_BYTES) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(TAIL_BYTES);
    const read = readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    const text = buf.subarray(0, read).toString("utf8");
    // The tail begins in the middle of a line. Drop that line.
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } finally {
    closeSync(fd);
  }
}

function readDay(magpieDir, day, provider, now) {
  const path = join(magpieDir, "usage.jsonl");
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  if (
    cache &&
    cache.path === path &&
    cache.day === day &&
    cache.provider === provider &&
    now - cache.at >= 0 &&
    now - cache.at < CACHE_MS
  ) {
    return cache.accounts;
  }

  const accounts = new Map();
  let text;
  try {
    text = readTail(path, st.size);
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || !line.includes(provider)) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.provider !== provider) continue;
    const accountName = String(row.providerAccount ?? "").trim();
    if (!accountName) continue;
    const at = Date.parse(row.t);
    if (!Number.isFinite(at) || dayKey(at) !== day) continue;

    const inTok = tokens(row.in);
    const outTok = tokens(row.out);
    const cacheRead = tokens(row.cache_read);
    const cacheWrite = tokens(row.cache_write);
    const total = inTok + outTok + cacheRead + cacheWrite;
    if (!total) continue;

    const key = accountName.toLowerCase();
    let account = accounts.get(key);
    if (!account) {
      account = {
        accountName,
        total: { in: 0, out: 0, cache: 0, total: 0 },
        models: new Map(),
      };
      accounts.set(key, account);
    }
    account.total.in += inTok;
    account.total.out += outTok;
    account.total.cache += cacheRead + cacheWrite;
    account.total.total += total;

    const modelName = String(row.model || row.served || "unknown").trim() || "unknown";
    let model = account.models.get(modelName);
    if (!model) {
      model = { name: modelName, in: 0, out: 0, cache: 0, total: 0 };
      account.models.set(modelName, model);
    }
    model.in += inTok;
    model.out += outTok;
    model.cache += cacheRead + cacheWrite;
    model.total += total;
  }

  for (const account of accounts.values()) {
    account.models = [...account.models.values()].sort(
      (a, b) => b.total - a.total || a.name.localeCompare(b.name),
    );
  }
  cache = { path, day, provider, at: now, accounts };
  return accounts;
}

// readAccountTokenUsage returns one account's figures for the local day, or
// null when Magpie keeps no usage log here. An account that made no calls today
// is still returned with zeroes, so the card can say "0" rather than silently
// hiding the row.
export function readAccountTokenUsage(magpieDir, accountName, { now = Date.now(), provider } = {}) {
  const name = String(accountName ?? "").trim();
  if (!magpieDir || !name || !provider) return null;
  const accounts = readDay(magpieDir, dayKey(now), provider, now);
  if (!accounts) return null;
  return accounts.get(name.toLowerCase()) ?? blankStats(name);
}

// tokenUsageWindows makes the card rows. The first row is the account's total;
// each model that served a call today gets its own row below it. These are text
// rows: Magpie shows their display string without a meter, and mergeQuotas skips
// them when it builds the "All accounts" summary (numbers from different
// accounts' model rows must not be added together).
export function tokenUsageWindows(stats, { now = Date.now() } = {}) {
  if (!stats) return [];
  const t = stats.total;
  const breakdown = (x) => {
    let out = `${formatTokens(x.total)} tokens · in ${formatTokens(x.in)} / out ${formatTokens(x.out)}`;
    if (x.cache) out += ` / cache ${formatTokens(x.cache)}`;
    return out;
  };
  const compactUse = (x) =>
    `${formatTokens(x.total)} tokens${x.cache ? ` · ${formatTokens(x.cache)} cached` : ""}`;
  const windows = [];
  const models = stats.models ?? [];
  // One model used today: its row is the account's total, so the card does not
  // repeat the same figure under "Today" and again under the model name.
  if (models.length === 1) {
    const model = models[0];
    const label = String(model.name || "unknown").replace(/-free$/i, "") || "unknown";
    windows.push({
      name: label,
      text: "tokens",
      display: `Today · ${compactUse(model)}`,
      resetsAt: nextMidnight(now),
    });
    return windows;
  }
  windows.push({
    name: "Today",
    text: "tokens",
    display: breakdown(t),
    ...(models.length ? {} : { resetsAt: nextMidnight(now) }),
  });
  for (const model of models) {
    const label = String(model.name || "unknown").replace(/-free$/i, "") || "unknown";
    windows.push({
      name: label,
      text: "tokens",
      display: compactUse(model),
    });
  }
  return windows;
}
