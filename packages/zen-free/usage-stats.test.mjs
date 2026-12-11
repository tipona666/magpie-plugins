import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ZenFreePlugin } from "./index.mjs";
import {
  clearUsageStatsCache,
  readAccountTokenUsage,
  tokenUsageWindows,
} from "./usage-stats.mjs";

const NOW = new Date(2026, 11, 11, 22, 30, 0).getTime();
const ACCOUNT = "[IGG] #03";

function localStamp(day, hour, minute = 0) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${day}T${pad(hour)}:${pad(minute)}:00`;
}

function line(extra = {}) {
  return JSON.stringify({
    provider: "opencode-zen-free",
    providerAccount: ACCOUNT,
    t: localStamp("2026-12-11", 10),
    model: "deepseek-v4.1-flash-free",
    in: 0,
    out: 0,
    cache_read: 0,
    cache_write: 0,
    ...extra,
  });
}

function makeDir(lines) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-usage-"));
  writeFileSync(join(dir, "usage.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

test("reads today's and the last 30 days' tokens per account and model", () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ in: 100, out: 20, cache_read: 30 }),
    line({ in: 50, out: 10 }),
    line({ model: "mimo-v2.6-flash-free", in: 200, out: 40, cache_write: 5 }),
    // Old calls inside the 30-day reference: they raise the limit, never
    // today's amount.
    line({ t: localStamp("2026-11-12", 12), in: 1000, out: 100 }),
    // Outside the reference, another provider, another account, or no tokens:
    // all ignored.
    line({ t: localStamp("2026-11-10", 12), in: 999, out: 999 }),
    line({ t: localStamp("2026-12-12", 0), in: 999, out: 999 }),
    line({ provider: "other-provider", in: 999, out: 999 }),
    line({ providerAccount: "", in: 999, out: 999 }),
    line({ in: 0, out: 0, cache_read: 0, cache_write: 0 }),
  ]);
  try {
    const stats = readAccountTokenUsage(dir, "[igg] #03", {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    assert.equal(stats.accountName, ACCOUNT);
    assert.deepEqual(stats.today, { in: 350, out: 70, cache: 35, total: 455 });
    assert.deepEqual(stats.days, { in: 1350, out: 170, cache: 35, total: 1555 });
    assert.equal(stats.models.length, 2);
    assert.equal(stats.models[0].name, "mimo-v2.6-flash");
    assert.equal(stats.models[0].today.total, 245);
    assert.equal(stats.models[1].name, "deepseek-v4.1-flash");
    assert.equal(stats.models[1].today.total, 210);
    assert.equal(stats.models[1].days.total, 1310);

    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.deepEqual(windows, [
      {
        name: "Today",
        amount: 455,
        limit: 1555,
        unit: "tokens",
        aside: true,
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one account is one counted row, ready for the all-accounts strip", () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ in: 10_000, out: 72 }),
    line({ t: localStamp("2026-11-20", 12), in: 20_000, out: 100 }),
  ]);
  try {
    const stats = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.deepEqual(windows[0], {
      name: "Today",
      amount: 10_072,
      limit: 30_172,
      unit: "tokens",
      aside: true,
    });
    assert.equal(windows[0].text, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an account with no calls today keeps a zero counted row when it has history", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ t: localStamp("2026-11-20", 12), in: 100, out: 20 })]);
  try {
    const stats = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    assert.equal(stats.today.total, 0);
    assert.equal(stats.days.total, 120);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.deepEqual(windows, [
      {
        name: "Today",
        amount: 0,
        limit: 120,
        unit: "tokens",
        aside: true,
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an account with no calls ever still gets a zero text row", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 100, out: 20 })]);
  try {
    const stats = readAccountTokenUsage(dir, "[IGG] #05", {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    assert.equal(stats.today.total, 0);
    assert.equal(stats.days.total, 0);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].display, "0 tokens · in 0 / out 0");
    assert.ok(windows[0].resetsAt);
    assert.equal(windows[0].text, "tokens");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no usage log means no token rows, not an error", () => {
  clearUsageStatsCache();
  const dir = mkdtempSync(join(tmpdir(), "zen-free-no-usage-"));
  try {
    assert.equal(
      readAccountTokenUsage(dir, ACCOUNT, { now: NOW, provider: "opencode-zen-free" }),
      null,
    );
    assert.deepEqual(tokenUsageWindows(null, { now: NOW }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 15 second cache can be cleared after new calls arrive", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 100, out: 20 })]);
  try {
    const first = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.equal(first.today.total, 120);
    writeFileSync(
      join(dir, "usage.jsonl"),
      `${line({ in: 100, out: 20 })}\n${line({ in: 1000, out: 0 })}\n`,
    );
    const cached = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "opencode-zen-free",
    });
    assert.equal(cached.today.total, 120);
    clearUsageStatsCache();
    const fresh = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "opencode-zen-free",
    });
    assert.equal(fresh.today.total, 1120);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the usage card includes the account's counted token rows", async () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ in: 100, out: 20, cache_read: 30 }),
    line({ model: "mimo-v2.6-flash-free", in: 200, out: 40 }),
  ]);
  try {
    const plugin = await ZenFreePlugin(
      { directory: dir, magpie: { cardActions: false } },
      {},
    );
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "public",
      accountId: ACCOUNT,
      metadata: { name: ACCOUNT },
    }));
    assert.equal(usage.windows.length, 1);
    assert.equal(usage.windows[0].name, "Today");
    assert.equal(usage.windows[0].amount, 390);
    assert.equal(usage.windows[0].limit, 390);
    assert.equal(usage.plan, "OpenCode Zen Free");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
