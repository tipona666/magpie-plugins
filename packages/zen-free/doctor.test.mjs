// P3: one offline report that says why a pool is not working.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDoctorReport, formatDoctorReport } from "./doctor.mjs";
import { noteAccountLimit } from "./proxy-health.mjs";
import { ZenFreePlugin } from "./index.mjs";

function makeMagpieDir(t, subscriptions = []) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "plugin-auth.json"), "{}\n");
  writeFileSync(join(dir, "zen-free-subscriptions.json"), JSON.stringify({ version: 1, subscriptions }, null, 2));
  return dir;
}

function makeSub(overrides = {}) {
  const now = Date.now();
  return {
    id: "s1",
    name: "住宅订阅A",
    url: "http://user:token@example.invalid/sub",
    filter: "",
    slotCount: 3,
    rotateEveryMin: 60,
    refreshEveryMin: 360,
    cursor: 0,
    userinfo: { upload: 1024 ** 3, download: 2 * 1024 ** 3, total: 10 * 1024 ** 3, expire: Math.floor(now / 1000) + 86400 * 20 },
    nodes: [
      { name: "US-01", healthy: true, latencyMs: 120, exitIp: "203.0.113.7" },
      { name: "US-02", healthy: true, latencyMs: 140, exitIp: "203.0.113.7" },
      { name: "JP-01", healthy: true, latencyMs: 180, exitIp: "198.51.100.4" },
      { name: "JP-02", healthy: true, latencyMs: 200, exitIp: "" },
      { name: "US-Dead", healthy: false, latencyMs: 0, lastError: "HTTP 503" },
    ],
    slots: [
      { index: 1, slotKey: "opencode-zen-free", accountName: "[住宅订阅A] #01", nodeName: "US-01", exitIp: "203.0.113.7", latencyMs: 120 },
      { index: 2, slotKey: "opencode-zen-free#ab12cd34", accountName: "[住宅订阅A] #02", nodeName: "JP-01", exitIp: "198.51.100.4", latencyMs: 180 },
    ],
    lastRefreshedAt: now - 13 * 3600_000,
    lastRotatedAt: now - 70 * 60_000,
    lastError: "",
    ...overrides,
  };
}

test("the report names shared egress addresses, short slot counts, stale refreshes and cooling slots", async (t) => {
  const sub = makeSub();
  const dir = makeMagpieDir(t, [sub]);
  const now = Date.now();
  await noteAccountLimit(dir, {
    scope: "@px:[住宅订阅A] #01",
    accountName: "[住宅订阅A] #01",
    subId: sub.id,
    headers: {},
    now,
  });

  const report = buildDoctorReport(dir, { now });
  assert.equal(report.totals.subscriptions, 1);
  assert.equal(report.totals.slots, 2);
  assert.equal(report.totals.healthyNodes, 4);
  assert.equal(report.totals.distinctAddresses, 2, "three known addresses, two distinct");
  assert.equal(report.totals.cooling, 1);

  const codes = report.findings.map((f) => f.code).sort();
  assert.deepEqual(
    codes,
    ["cooling-accounts", "cooling-slots", "shared-exit-ip", "slots-below-target", "stale-refresh", "unknown-exit-ip"],
  );

  const shared = report.findings.find((f) => f.code === "shared-exit-ip");
  assert.deepEqual(shared.detail, [{ ip: "203.0.113.7", names: ["US-01", "US-02"] }]);

  const en = formatDoctorReport(report, "en");
  assert.match(en, /OpenCode Zen Free doctor/);
  assert.match(en, /\[住宅订阅A\] · slots 2\/3 · healthy 4\/5 · distinct egress 2/);
  assert.match(en, /203\.0\.113\.7 \(US-01, US-02\).*one allowance each/);
  assert.match(en, /429 \[住宅订阅A\] #01: 1 time\(s\), 429 cooldown until \d{2}:\d{2} UTC/);
  assert.match(en, /not refreshed since/);

  const zh = formatDoctorReport(report, "zh");
  assert.match(zh, /独立出口 2/);
  assert.match(zh, /只算一份额度/);
  assert.match(zh, /429 冷却至/);
  assert.match(zh, /槽位 2\/3/);

  // No subscription URL or subscription token ever reaches the report.
  assert.doesNotMatch(en + zh, /example\.invalid|user:token/);
});

test("an empty pool still prints a report instead of failing", (t) => {
  const dir = makeMagpieDir(t, []);
  const report = buildDoctorReport(dir);
  assert.equal(report.totals.subscriptions, 0);
  assert.deepEqual(report.findings, []);
  assert.match(formatDoctorReport(report, "en"), /no Clash subscription imported yet/);
  assert.match(formatDoctorReport(report, "en"), /✓ no problems found/);
  assert.match(formatDoctorReport(report, "zh"), /没有已导入的 Clash 订阅/);
});

test("the health report is reachable from a card action in both languages", async (t) => {
  const sub = makeSub();
  const dir = makeMagpieDir(t, [sub]);
  const hooks = await ZenFreePlugin({ directory: dir, magpie: { cardActions: true } });
  const auth = {
    type: "api",
    key: "public",
    accountId: "[住宅订阅A] #01",
    metadata: { proxyId: "@px", clashSubId: "s1", clashSlotIndex: 1, clashExitIp: "203.0.113.7" },
  };
  const usage = await hooks.auth.usage(async () => auth);
  assert.ok(usage.actions.some((action) => action.id === "doctor"));
  assert.equal(usage.actions.find((a) => a.id === "doctor").labels.zh, "体检报告");

  const out = await hooks.auth.action(async () => auth, {}, { id: "doctor" });
  assert.match(out.message, /distinct egress 2/);
  assert.match(out.messages.zh, /独立出口 2/);
  assert.doesNotMatch(JSON.stringify(out), /example\.invalid/);
});

test("scripts/zen-doctor.mjs prints the report and exits non-zero when it finds problems", (t) => {  const dir = makeMagpieDir(t, [makeSub()]);
  const script = join(import.meta.dirname, "..", "..", "scripts", "zen-doctor.mjs");
  const run = (extra) =>
    spawnSync(process.execPath, [script, "--dir", dir, ...extra], { encoding: "utf8" });

  const json = run(["--json"]);
  assert.equal(json.status, 1, "a finding makes the CLI exit non-zero for cron/CI");
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.totals.subscriptions, 1);

  const zh = run(["--zh"]);
  assert.equal(zh.status, 1);
  assert.match(zh.stdout, /OpenCode Zen Free 体检/);
  assert.match(zh.stdout, /只算一份额度/);
});
