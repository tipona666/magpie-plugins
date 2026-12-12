import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { maintainDueClashSubscriptions, refreshClashSubscriptions, retryPausedClashSlots, rotateClashSubscriptions } from "./clash-subscriptions.mjs";
import { PROVIDER } from "./models.mjs";
import { appendSubscriptionLogs, readSubscriptionLogs, subscriptionLogsPath, SUBSCRIPTION_LOG_RETENTION_MS } from "./subscription-logs.mjs";

const NOW = new Date(2026, 11, 12, 0, 30).getTime();

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-subscription-logs-"));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("zen-free-subscription-logs-"));
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function entry(extra = {}) {
  return { at: NOW, action: "rotate", trigger: "manual", status: "success", subscriptionId: "s1", subscriptionName: "测试订阅", counts: { rotated: 1 }, ...extra };
}

function fixture(t, overrides = {}) {
  const dir = makeDir(t);
  const url = join(dir, "nodes.json");
  writeFileSync(url, JSON.stringify({ proxies: [
    { name: "A", type: "http", server: "127.0.0.1", port: 8001 },
    { name: "B", type: "http", server: "127.0.0.1", port: 8002 },
  ] }));
  const nodes = ["A", "B"].map((name, i) => ({
    name, proxyId: `p${name}`, healthy: true, latencyMs: 10 + i,
    bindingProxyRef: `http://proxy-login:proxy-password@127.0.0.1:${8001 + i}`,
    storedProxyRef: `http://proxy-login:proxy-password@127.0.0.1:${8001 + i}`,
    exitIp: `192.0.2.${i + 1}`,
  }));
  const sub = {
    id: "s1", name: "测试订阅", url, slotCount: 1, cursor: 0,
    rotateEveryMin: 60, refreshEveryMin: 360, lastRotatedAt: NOW, lastRefreshedAt: NOW,
    nodes,
    slots: [{ index: 1, slotKey: PROVIDER, accountName: "[测试订阅] #01", nodeName: "A", proxyId: "pA", exitIp: nodes[0].exitIp, storedProxyRef: nodes[0].storedProxyRef }],
    ...overrides,
  };
  writeFileSync(join(dir, "zen-free-subscriptions.json"), JSON.stringify({ version: 1, subscriptions: [sub] }));
  return { dir, sub };
}

test("retains a rolling 24 hours across midnight and prunes the stored file on reads", async (t) => {
  const dir = makeDir(t);
  assert.equal(await appendSubscriptionLogs(dir, [
    entry({ at: NOW - SUBSCRIPTION_LOG_RETENTION_MS - 1 }),
    entry({ at: NOW - SUBSCRIPTION_LOG_RETENTION_MS }),
    entry({ at: NOW - 3 * 60 * 60 * 1000 }),
    entry(),
    entry({ at: NOW + 1 }),
  ], { now: NOW }), true);
  let logs = await readSubscriptionLogs(dir, { now: NOW });
  assert.deepEqual(logs.map((log) => log.at), [NOW, NOW - 3 * 60 * 60 * 1000, NOW - SUBSCRIPTION_LOG_RETENTION_MS]);
  logs = await readSubscriptionLogs(dir, { now: NOW + 1 });
  assert.equal(logs.length, 2);
  assert.equal(JSON.parse(readFileSync(subscriptionLogsPath(dir), "utf8")).entries.length, 2);
  assert.equal(existsSync(`${subscriptionLogsPath(dir)}.bak`), false, "expired logs must not survive in a backup");
  if (process.platform !== "win32") assert.equal(statSync(subscriptionLogsPath(dir)).mode & 0o777, 0o600);
  assert.deepEqual(await readSubscriptionLogs(dir, { now: NOW + SUBSCRIPTION_LOG_RETENTION_MS + 1 }), []);
  assert.deepEqual(JSON.parse(readFileSync(subscriptionLogsPath(dir), "utf8")).entries, []);
});

test("concurrent log writers preserve every entry with unique IDs", async (t) => {
  const dir = makeDir(t);
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => appendSubscriptionLogs(dir, [entry({ subscriptionName: `订阅 ${i}` })], { now: NOW })));
  assert.ok(results.every(Boolean));
  const logs = await readSubscriptionLogs(dir, { now: NOW });
  assert.equal(logs.length, 25);
  assert.equal(new Set(logs.map((log) => log.id)).size, 25);
  assert.equal(new Set(logs.map((log) => log.subscriptionName)).size, 25);
});

test("logs redact subscription sources, tokens and proxy credentials and only retain public fields", async (t) => {
  const dir = makeDir(t);
  const url = "https://sub-login:sub-password@example.test/private/path-token?token=subscription-token";
  const proxy = "http://proxy-login:proxy-password@127.0.0.1:8080";
  await appendSubscriptionLogs(dir, [entry({
    message: `HTTP 503 ${url}; ${proxy}; subscription-token proxy-password; token=unrelated-token; Authorization: Bearer opaque-value`,
    url, password: "unexpected-password",
    counts: { rotated: 1, url },
    changes: [null, { slotIndex: 1, accountName: "测试账号", fromNode: "A", toNode: proxy, fromStatus: "active", toStatus: "paused", storedProxyRef: proxy }],
  })], { now: NOW, subscriptions: [{ url, nodes: [{ bindingProxyRef: proxy }] }] });
  const raw = readFileSync(subscriptionLogsPath(dir), "utf8");
  for (const secret of [url, proxy, "sub-login", "sub-password", "path-token", "subscription-token", "proxy-login", "proxy-password", "unrelated-token", "opaque-value", "unexpected-password"]) assert.ok(!raw.includes(secret), secret);
  const [log] = await readSubscriptionLogs(dir, { now: NOW });
  assert.match(log.message, /HTTP 503/);
  assert.match(log.message, /\[redacted\]/);
  assert.equal(log.changes.length, 1);
  assert.deepEqual(log.counts, { rotated: 1 });
  assert.equal(log.url, undefined);
  assert.equal(log.changes[0].storedProxyRef, undefined);
});

test("missing and damaged log files recover, while unusable storage cannot fail a rotation", async (t) => {
  const { dir } = fixture(t);
  assert.deepEqual(await readSubscriptionLogs(dir, { now: NOW }), []);
  writeFileSync(subscriptionLogsPath(dir), "broken JSON");
  assert.deepEqual(await readSubscriptionLogs(dir, { now: NOW }), []);
  assert.equal(await appendSubscriptionLogs(dir, [entry()], { now: NOW }), true);
  assert.equal((await readSubscriptionLogs(dir, { now: NOW })).length, 1);
  rmSync(subscriptionLogsPath(dir));
  mkdirSync(subscriptionLogsPath(dir));
  const result = await rotateClashSubscriptions({ magpieDir: dir, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.rotatedSlots, 1);
  assert.equal(await appendSubscriptionLogs(dir, [entry()], { now: NOW }), false);
});

test("manual rotation and automatic idle checks, rotations and refreshes log actual binding changes", async (t) => {
  const { dir } = fixture(t);
  await rotateClashSubscriptions({ magpieDir: dir, now: NOW });
  let [log] = await readSubscriptionLogs(dir, { now: NOW });
  assert.equal(log.action, "rotate");
  assert.equal(log.trigger, "manual");
  assert.equal(log.status, "success");
  assert.equal(log.changes[0].fromNode, "A");
  assert.equal(log.changes[0].toNode, "B");
  assert.equal(log.changes[0].toExitIp, "192.0.2.2");
  assert.ok(!readFileSync(subscriptionLogsPath(dir), "utf8").includes("proxy-password"));

  await maintainDueClashSubscriptions({ magpieDir: dir, now: NOW + 60_000 });
  [log] = await readSubscriptionLogs(dir, { now: NOW + 60_000 });
  assert.equal(log.action, "poll");
  assert.equal(log.trigger, "auto");
  assert.equal(log.counts.checked, 1);
  assert.equal(log.counts.rotated, 0);

  const rotatedAt = NOW + 61 * 60_000;
  await maintainDueClashSubscriptions({ magpieDir: dir, now: rotatedAt });
  let logs = await readSubscriptionLogs(dir, { now: rotatedAt });
  assert.equal(logs[0].action, "poll");
  assert.equal(logs[0].counts.rotated, 1);
  assert.equal(logs[1].action, "rotate");
  assert.equal(logs[1].trigger, "auto");
  assert.equal(logs[1].changes[0].fromNode, "B");
  assert.equal(logs[1].changes[0].toNode, "A");

  const refreshedAt = NOW + 361 * 60_000;
  const result = await maintainDueClashSubscriptions({ magpieDir: dir, now: refreshedAt, probeNode: async () => ({ ok: true, latencyMs: 10 }) });
  assert.equal(result.refreshed, 1);
  logs = await readSubscriptionLogs(dir, { now: refreshedAt });
  assert.equal(logs[0].counts.refreshed, 1);
  assert.equal(logs[1].action, "refresh");
  assert.equal(logs[1].trigger, "auto");
  assert.equal(logs[1].counts.healthyCount, 2);
});

test("failed refreshes and skipped rotations carry their reasons", async (t) => {
  const { dir } = fixture(t);
  const result = await refreshClashSubscriptions({ magpieDir: dir, now: NOW, probeNode: async () => ({ ok: false, latencyMs: 1, error: "HTTP 403" }) });
  assert.equal(result.ok, false);
  let [log] = await readSubscriptionLogs(dir, { now: NOW });
  assert.equal(log.action, "refresh");
  assert.equal(log.status, "error");
  assert.match(log.message, /无可用/);
  assert.match(log.message, /A: HTTP 403/);

  const { dir: unavailable, sub } = fixture(t);
  writeFileSync(join(unavailable, "zen-free-subscriptions.json"), JSON.stringify({ subscriptions: [{ ...sub, nodes: sub.nodes.map((node) => ({ ...node, healthy: false })) }] }));
  await rotateClashSubscriptions({ magpieDir: unavailable, now: NOW });
  [log] = await readSubscriptionLogs(unavailable, { now: NOW });
  assert.equal(log.status, "skipped");
  assert.equal(log.message, "无可用节点");
  await maintainDueClashSubscriptions({ magpieDir: unavailable, now: NOW + 61 * 60_000 });
  [log] = await readSubscriptionLogs(unavailable, { now: NOW + 61 * 60_000 });
  assert.equal(log.action, "poll");
  assert.equal(log.status, "warning");
  assert.equal(log.counts.skipped, 1);
});

test("paused slot retry logs failed attempts and recovery under the same slot", async (t) => {
  const { dir, sub } = fixture(t);
  const paused = { index: 2, slotKey: `${PROVIDER}#02`, accountName: "[测试订阅] #02", nodeName: "B", proxyId: "pB", exitIp: "192.0.2.2", storedProxyRef: sub.nodes[1].storedProxyRef, status: "paused", attempts: 1, nextRetryAt: 0 };
  writeFileSync(join(dir, "zen-free-subscriptions.json"), JSON.stringify({ subscriptions: [{ ...sub, slotCount: 2, slots: [...sub.slots, paused] }] }));
  await retryPausedClashSlots({ magpieDir: dir, now: NOW, probeNode: async () => ({ ok: false, latencyMs: 1, error: "timeout" }) });
  let [log] = await readSubscriptionLogs(dir, { now: NOW });
  assert.equal(log.status, "warning");
  assert.equal(log.counts.retried, 1);
  assert.match(log.message, /timeout/);

  await retryPausedClashSlots({ magpieDir: dir, now: NOW + 2 * 60_000, probeNode: async () => ({ ok: true, latencyMs: 10 }) });
  [log] = await readSubscriptionLogs(dir, { now: NOW + 2 * 60_000 });
  assert.equal(log.status, "success");
  assert.equal(log.counts.resumed, 1);
  assert.equal(log.changes[0].slotIndex, 2);
  assert.equal(log.changes[0].fromStatus, "paused");
  assert.equal(log.changes[0].toStatus, "active");
});

test("operation exceptions are logged and still propagate to the caller", async (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, "providers.json"), "broken JSON");
  await assert.rejects(rotateClashSubscriptions({ magpieDir: dir, now: NOW }));
  const [log] = await readSubscriptionLogs(dir, { now: NOW });
  assert.equal(log.action, "rotate");
  assert.equal(log.status, "error");
  assert.equal(log.subscriptionName, "测试订阅");
  assert.ok(log.message);
});
