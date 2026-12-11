// Token use, read from the usage log Magpie already keeps.
//
// The plugin does not proxy these requests itself, so the only local record of
// what an account served is Magpie's own usage.jsonl. We read it without
// writing anything, count each account's and model's tokens for today, and
// keep the last 30 days beside them as the reference the card's summary shows.
// Prompts and responses are never part of the log and are never read here.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

// usage.jsonl is append-only. The rows we need are at the end, so a large file
// only needs its tail; 64 MiB covers a month of ordinary use and keeps a card
// refresh from reading a multi-hundred-megabyte history.
const TAIL_BYTES = 64 * 1024 * 1024;
const CACHE_MS = 15_000;
// "Today" is compared with the same account and model over this many local
// days. Magpie's All-accounts strip adds counted windows of one name and unit,
// so this is what makes the strip a channel total instead of a text-only row.
const PERIOD_DAYS = 30;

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

function zeroTotals() {
  return { in: 0, out: 0, cache: 0, total: 0 };
}

function addRow(totals, row) {
  const inTok = tokens(row.in);
  const outTok = tokens(row.out);
  const cache = tokens(row.cache_read) + tokens(row.cache_write);
  const total = inTok + outTok + cache;
  if (!total) return false;
  totals.in += inTok;
  totals.out += outTok;
  totals.cache += cache;
  totals.total += total;
  return true;
}

function modelLabel(value) {
  return String(value || "unknown").replace(/-free$/i, "").trim() || "unknown";
}

function blankStats(accountName) {
  return {
    accountName,
    today: zeroTotals(),
    days: zeroTotals(),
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

function readPeriod(magpieDir, provider, now) {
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
    cache.provider === provider &&
    cache.days === PERIOD_DAYS &&
    now - cache.at >= 0 &&
    now - cache.at < CACHE_MS
  ) {
    return cache.accounts;
  }

  const today = dayKey(now);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (PERIOD_DAYS - 1));
  const firstDay = dayKey(start.getTime());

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
    if (!Number.isFinite(at)) continue;
    const day = dayKey(at);
    // The log is append-only, but a clock can put a row a little ahead; only a
    // local day inside the window counts.
    if (!day || day < firstDay || day > today) continue;

    const key = accountName.toLowerCase();
    let account = accounts.get(key);
    if (!account) {
      account = {
        accountName,
        today: zeroTotals(),
        days: zeroTotals(),
        models: new Map(),
      };
      accounts.set(key, account);
    }

    const label = modelLabel(row.model || row.served);
    let model = account.models.get(label);
    if (!model) {
      model = { name: label, today: zeroTotals(), days: zeroTotals() };
      account.models.set(label, model);
    }

    // A row with no tokens is not a call Magpie counted; it also must not
    // create an empty model row in a card.
    if (day === today) addRow(account.today, row);
    addRow(account.days, row);
    if (day === today) addRow(model.today, row);
    addRow(model.days, row);
  }

  for (const account of accounts.values()) {
    account.models = [...account.models.values()]
      .filter((model) => model.days.total > 0)
      .sort((a, b) => b.today.total - a.today.total || b.days.total - a.days.total || a.name.localeCompare(b.name));
  }
  cache = { path, provider, days: PERIOD_DAYS, at: now, accounts };
  return accounts;
}

// readAccountTokenUsage returns one account's figures for today and the last
// 30 local days, or null when Magpie keeps no usage log here. An account that
// made no calls today is still returned with zeroes, so the card can say "0"
// rather than silently hiding the row.
export function readAccountTokenUsage(magpieDir, accountName, { now = Date.now(), provider } = {}) {
  const name = String(accountName ?? "").trim();
  if (!magpieDir || !name || !provider) return null;
  const accounts = readPeriod(magpieDir, provider, now);
  if (!accounts) return null;
  return accounts.get(name.toLowerCase()) ?? blankStats(name);
}

// tokenUsageWindows makes the card rows. One row per model used today carries
// today's tokens as its amount and the same model's last-30-days tokens as its
// limit: Magpie draws the count and bar, and its All-accounts strip adds those
// amounts and limits over the provider's accounts. The strip therefore shows
// the channel's total, while each account keeps its own one line per model.
// Today's count is not written as a text row: mergeQuotas leaves text rows out
// of the summary.
export function tokenUsageWindows(stats, { now = Date.now() } = {}) {
  if (!stats) return [];
  const models = (stats.models ?? []).filter((model) => model.today.total > 0);
  if (!models.length) {
    return [
      {
        name: "Today",
        text: "tokens",
        display: "0 tokens · in 0 / out 0",
        resetsAt: nextMidnight(now),
      },
    ];
  }
  return models.map((model) => ({
    // The model names the row in the All-accounts strip, as the other cards'
    // model rows do; the account's own display says that the amount is today.
    name: model.name,
    amount: model.today.total,
    limit: Math.max(model.days.total, model.today.total),
    unit: "tokens",
    // This is a usage figure, not a vendor allowance: keep it out of routing
    // and account caps, while mergeQuotas still adds it for the summary.
    aside: true,
    // A null share keeps the account's own row as words rather than a meter
    // (Magpie's quotaNoShare). The window still has a count and a limit, so
    // mergeQuotas includes it in the All-accounts summary above the cards.
    used: null,
    display: `Today · ${formatTokens(model.today.total)} tokens${
      model.today.cache ? ` · ${formatTokens(model.today.cache)} cached` : ""
    }`,
  }));
}
