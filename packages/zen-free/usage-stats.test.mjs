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

test("reads today's tokens per account and per model", () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ in: 100, out: 20, cache_read: 30 }),
    line({ in: 50, out: 10 }),
    line({ model: "mimo-v2.6-flash-free", in: 200, out: 40, cache_write: 5 }),
    // Not today, another provider, another account, or no tokens: all ignored.
    line({ t: localStamp("2026-12-10", 23), in: 999, out: 999 }),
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
    assert.deepEqual(stats.total, { in: 350, out: 70, cache: 35, total: 455 });
    assert.equal(stats.models.length, 2);
    assert.equal(stats.models[0].name, "mimo-v2.6-flash-free");
    assert.equal(stats.models[0].total, 245);
    assert.equal(stats.models[1].name, "deepseek-v4.1-flash-free");
    assert.equal(stats.models[1].total, 210);

    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 3);
    assert.equal(windows[0].name, "Today");
    assert.equal(windows[0].display, "455 tokens · in 350 / out 70 / cache 35");
    assert.equal(windows[0].resetsAt, undefined);
    assert.equal(windows[1].name, "mimo-v2.6-flash");
    assert.equal(windows[1].display, "245 tokens · 5 cached");
    assert.equal(windows[2].name, "deepseek-v4.1-flash");
    assert.equal(windows[2].display, "210 tokens · 30 cached");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one model used today is named on its only row", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 10_000, out: 72 })]);
  try {
    const stats = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].name, "deepseek-v4.1-flash");
    assert.equal(windows[0].display, "Today · 10.1k tokens");
    assert.ok(windows[0].resetsAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an account with no calls today still gets a zero row", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 100, out: 20 })]);
  try {
    const stats = readAccountTokenUsage(dir, "[IGG] #05", {
      now: NOW,
      provider: "opencode-zen-free",
    });
    assert.ok(stats);
    assert.equal(stats.total.total, 0);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].display, "0 tokens · in 0 / out 0");
    assert.ok(windows[0].resetsAt);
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
    assert.equal(first.total.total, 120);
    writeFileSync(
      join(dir, "usage.jsonl"),
      `${line({ in: 100, out: 20 })}\n${line({ in: 1000, out: 0 })}\n`,
    );
    const cached = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "opencode-zen-free",
    });
    assert.equal(cached.total.total, 120);
    clearUsageStatsCache();
    const fresh = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "opencode-zen-free",
    });
    assert.equal(fresh.total.total, 1120);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the usage card includes the account's token windows", async () => {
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
    assert.equal(usage.windows.length, 3);
    assert.equal(usage.windows[0].name, "Today");
    assert.match(usage.windows[0].display, /^390 tokens /);
    assert.equal(usage.windows[1].name, "mimo-v2.6-flash");
    assert.equal(usage.plan, "OpenCode Zen Free");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
