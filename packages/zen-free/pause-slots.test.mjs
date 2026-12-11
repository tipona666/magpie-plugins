import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearClashRequestFailure,
  isPausedSlot,
  noteClashRequestFailure,
  planSlotsAfterProbe,
  probeProxyNodes,
  readClashSubscriptions,
  refreshClashSubscriptions,
  retryPausedClashSlots,
  rotateClashSubscriptions,
} from "./clash-subscriptions.mjs";
import { readZenFreeAccounts } from "./magpie-proxies.mjs";

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-pause-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSubs(dir, sub) {
  writeFileSync(
    join(dir, "zen-free-subscriptions.json"),
    `${JSON.stringify({ version: 1, subscriptions: [sub] }, null, 2)}\n`,
    "utf8",
  );
}

function slot(index, nodeName, extra = {}) {
  return {
    index,
    slotKey: index === 1 ? "opencode-zen-free" : `opencode-zen-free#0${index}`,
    accountName: index === 1 ? "[T]" : `[T] #0${index}`,
    nodeName,
    proxyId: `p${index}`,
    storedProxyRef: `http://127.0.0.1:${index}`,
    exitIp: `10.0.0.${index}`,
    latencyMs: 30,
    ...extra,
  };
}

function node(name, extra = {}) {
  return {
    name,
    proxyId: `p${name}`,
    bindingProxyRef: `http://127.0.0.1:${name}`,
    storedProxyRef: `http://127.0.0.1:${name}`,
    healthy: true,
    latencyMs: 20,
    exitIp: `192.0.2.${name}`,
    ...extra,
  };
}

test("probe retries one quick connection blip but not a timeout or a 429", async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) return { ok: false, latencyMs: 12, error: "read ECONNRESET" };
    return { ok: true, latencyMs: 8 };
  };
  const [retried] = await probeProxyNodes([node("1")], "https://example.test/models", {
    probeNode: flaky,
    retryDelayMs: 0,
  });
  assert.equal(calls, 2);
  assert.equal(retried.healthy, true);
  assert.equal(retried.probeAttempts, 2);

  calls = 0;
  const slow = async () => {
    calls++;
    return { ok: false, latencyMs: 5_000, error: "timeout" };
  };
  const [timedOut] = await probeProxyNodes([node("2")], "https://example.test/models", {
    probeNode: slow,
    retryDelayMs: 0,
  });
  assert.equal(calls, 1);
  assert.equal(timedOut.healthy, false);

  calls = 0;
  const limited = async () => {
    calls++;
    return { ok: false, latencyMs: 40, error: "HTTP 429" };
  };
  const [limitedRes] = await probeProxyNodes([node("3")], "https://example.test/models", {
    probeNode: limited,
    retryDelayMs: 0,
  });
  assert.equal(calls, 1);
  assert.equal(limitedRes.healthy, false);
  assert.equal(limitedRes.lastError, "HTTP 429");
});

test("a failed slot is paused, while slot 1 is protected for rebinding", () => {
  const sub = {
    id: "s1",
    name: "T",
    slotCount: 3,
    slots: [slot(1, "A"), slot(2, "B"), slot(3, "C")],
  };
  const probed = [node("A"), node("B", { healthy: false, lastError: "timeout" }), node("C")];
  const plan = planSlotsAfterProbe({
    sub,
    probed,
    healthyNodes: probed.filter((n) => n.healthy),
    desiredSlots: 3,
    nextCursor: 0,
    now: 1_000,
  });
  assert.deepEqual(
    plan.paused.map((slotMeta) => slotMeta.index),
    [2],
  );
  assert.equal(plan.paused[0].status, "paused");
  assert.equal(plan.paused[0].nextRetryAt, 1_000 + 60_000);
  assert.deepEqual(
    plan.picked.map((n) => n.name),
    ["A", "C"],
  );

  const primaryDead = planSlotsAfterProbe({
    sub: { ...sub, slots: [slot(1, "A"), slot(2, "B")] },
    probed: [node("A", { healthy: false }), node("B")],
    healthyNodes: [node("B")],
    desiredSlots: 2,
    nextCursor: 0,
    now: 1_000,
  });
  assert.equal(primaryDead.paused.length, 0);
  assert.deepEqual(
    primaryDead.picked.map((n) => n.name),
    ["B"],
  );
});

test("a recovered paused slot comes back at its old index and exit IP collision stays paused", () => {
  const sub = {
    id: "s1",
    name: "T",
    slotCount: 2,
    slots: [slot(1, "A"), slot(2, "B", { status: "paused", attempts: 2 })],
  };
  const recovered = planSlotsAfterProbe({
    sub,
    probed: [node("A", { exitIp: "203.0.113.9" }), node("B", { exitIp: "203.0.113.10" })],
    healthyNodes: [node("A"), node("B")],
    desiredSlots: 2,
    nextCursor: 0,
    now: 1_000,
  });
  assert.equal(recovered.paused.length, 0);
  assert.deepEqual(recovered.assignments, [
    {
      slotIndex: 2,
      node: recovered.assignments[0].node,
    },
  ]);
  assert.equal(recovered.assignments[0].node.name, "B");

  const collision = planSlotsAfterProbe({
    sub,
    probed: [node("A", { exitIp: "203.0.113.9" }), node("B", { exitIp: "203.0.113.9" })],
    healthyNodes: [node("A"), node("B")],
    desiredSlots: 2,
    nextCursor: 0,
    now: 1_000,
  });
  assert.equal(collision.paused.length, 1);
  assert.equal(collision.paused[0].index, 2);
});

test("refresh pauses a dead slot and removes its account while keeping its metadata", async (t) => {
  const dir = makeDir(t);
  const source = join(dir, "nodes.yaml");
  writeFileSync(
    source,
    [
      "proxies:",
      '  - { name: "A", type: http, server: 127.0.0.1, port: 8001 }',
      '  - { name: "B", type: http, server: 127.0.0.1, port: 8002 }',
      '  - { name: "C", type: http, server: 127.0.0.1, port: 8003 }',
    ].join("\n"),
    "utf8",
  );
  writeSubs(dir, {
    id: "s1",
    name: "T",
    url: source,
    slotCount: 3,
    cursor: 0,
    slots: [slot(1, "A"), slot(2, "B"), slot(3, "C")],
    nodes: [node("A"), node("B"), node("C")],
  });
  const accounts = {
    "opencode-zen-free": {
      type: "api",
      key: "public",
      accountId: "[T]",
      metadata: { clashSubId: "s1", clashSlotIndex: 1 },
    },
    "opencode-zen-free#02": {
      type: "api",
      key: "public",
      accountId: "[T] #02",
      metadata: { clashSubId: "s1", clashSlotIndex: 2 },
    },
    "opencode-zen-free#03": {
      type: "api",
      key: "public",
      accountId: "[T] #03",
      metadata: { clashSubId: "s1", clashSlotIndex: 3 },
    },
  };
  writeFileSync(join(dir, "plugin-auth.json"), `${JSON.stringify(accounts, null, 2)}\n`, "utf8");

  const probeNode = async (ref) =>
    String(ref).endsWith(":8002")
      ? { ok: false, latencyMs: 3, error: "ECONNREFUSED" }
      : { ok: true, latencyMs: 9 };

  const res = await refreshClashSubscriptions({
    magpieDir: dir,
    probeNode,
    now: 20_000,
  });
  assert.equal(res.ok, true);
  assert.equal(res.details[0].activeSlots, 2);
  assert.equal(res.details[0].pausedSlots, 1);

  const updated = readClashSubscriptions(dir)[0];
  assert.equal(updated.slots.length, 3);
  assert.equal(isPausedSlot(updated.slots[1]), true);
  assert.equal(updated.slots[1].accountName, "[T] #02");
  assert.equal(updated.slots[1].attempts, 1);

  const keys = readZenFreeAccounts(dir).map((account) => account.slotKey);
  assert.deepEqual(keys, ["opencode-zen-free", "opencode-zen-free#03"]);
});

test("two request failures pause a node immediately, but only when a control node answers", async (t) => {
  const dir = makeDir(t);
  const sub = {
    id: "s1",
    name: "T",
    url: "http://example.test/sub",
    slotCount: 2,
    slots: [slot(1, "A"), slot(2, "B")],
    nodes: [node("A"), node("B")],
  };
  writeSubs(dir, sub);
  writeFileSync(
    join(dir, "plugin-auth.json"),
    JSON.stringify(
      {
        "opencode-zen-free": {
          type: "api",
          key: "public",
          accountId: "[T]",
          metadata: { clashSubId: "s1", clashSlotIndex: 1 },
        },
        "opencode-zen-free#02": {
          type: "api",
          key: "public",
          accountId: "[T] #02",
          metadata: { clashSubId: "s1", clashSlotIndex: 2 },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  let nodeBHealthy = false;
  const probeNode = async (ref) => {
    if (!String(ref).endsWith(":B")) return { ok: true, latencyMs: 8 };
    return nodeBHealthy
      ? { ok: true, latencyMs: 8 }
      : { ok: false, latencyMs: 3, error: "ECONNRESET" };
  };

  const first = await noteClashRequestFailure({
    magpieDir: dir,
    subId: "s1",
    slotIndex: 2,
    reason: "ECONNRESET",
    probeNode,
    now: 1_000,
  });
  assert.equal(first.paused, false);
  // A success between failures restarts the count: one more failure is not
  // enough to pause.
  clearClashRequestFailure("s1", 2);
  const afterClear = await noteClashRequestFailure({
    magpieDir: dir,
    subId: "s1",
    slotIndex: 2,
    reason: "ECONNRESET",
    probeNode,
    now: 1_500,
  });
  assert.equal(afterClear.paused, false);
  assert.equal(afterClear.count, 1);

  const confirmed = await noteClashRequestFailure({
    magpieDir: dir,
    subId: "s1",
    slotIndex: 2,
    reason: "ECONNRESET",
    probeNode,
    now: 2_000,
  });
  assert.equal(confirmed.paused, true);
  let updated = readClashSubscriptions(dir)[0];
  assert.equal(isPausedSlot(updated.slots[1]), true);
  assert.match(updated.slots[1].lastError, /request failed: ECONNRESET/);
  assert.deepEqual(
    readZenFreeAccounts(dir).map((account) => account.slotKey),
    ["opencode-zen-free"],
  );

  // Recover it, then show that a global outage (control node also down) does
  // not pause the slot: this is Zen/network, not the proxy.
  nodeBHealthy = true;
  await retryPausedClashSlots({ magpieDir: dir, probeNode, now: 200_000 });
  nodeBHealthy = false;
  const controlDown = async () => ({ ok: false, latencyMs: 3, error: "fetch failed" });
  await noteClashRequestFailure({
    magpieDir: dir,
    subId: "s1",
    slotIndex: 2,
    reason: "fetch failed",
    probeNode: controlDown,
    now: 300_000,
  });
  const afterOutage = await noteClashRequestFailure({
    magpieDir: dir,
    subId: "s1",
    slotIndex: 2,
    reason: "fetch failed",
    probeNode: controlDown,
    now: 301_000,
  });
  assert.equal(afterOutage.paused, false);
  assert.equal(afterOutage.control, "failed");
  updated = readClashSubscriptions(dir)[0];
  assert.equal(isPausedSlot(updated.slots[1]), false);
});

test("rotation keeps a paused slot out of service and removes only its account", async (t) => {
  const dir = makeDir(t);
  const sub = {
    id: "s1",
    name: "T",
    url: "http://example.test/sub",
    slotCount: 3,
    cursor: 0,
    rotateEveryMin: 60,
    refreshEveryMin: 360,
    slots: [
      slot(1, "A"),
      slot(2, "B", { status: "paused", attempts: 1, nextRetryAt: Date.now() + 60_000 }),
      slot(3, "C"),
    ],
    nodes: [node("A"), node("B", { healthy: false }), node("C")],
  };
  writeSubs(dir, sub);
  writeFileSync(
    join(dir, "plugin-auth.json"),
    JSON.stringify(
      {
        "opencode-zen-free": {
          type: "api",
          key: "public",
          accountId: "[T]",
          metadata: { clashSubId: "s1", clashSlotIndex: 1 },
        },
        "opencode-zen-free#02": {
          type: "api",
          key: "public",
          accountId: "[T] #02",
          metadata: { clashSubId: "s1", clashSlotIndex: 2 },
        },
        "opencode-zen-free#03": {
          type: "api",
          key: "public",
          accountId: "[T] #03",
          metadata: { clashSubId: "s1", clashSlotIndex: 3 },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const res = await rotateClashSubscriptions({ magpieDir: dir, now: 5_000 });
  assert.equal(res.ok, true);
  const updated = readClashSubscriptions(dir)[0];
  assert.deepEqual(
    updated.slots.map((s) => [s.index, isPausedSlot(s)]),
    [
      [1, false],
      [2, true],
      [3, false],
    ],
  );
  const keys = readZenFreeAccounts(dir).map((account) => account.slotKey);
  assert.deepEqual(keys, ["opencode-zen-free", "opencode-zen-free#03"]);
});

test("retry pauses on failure and restores the same account on success", async (t) => {
  const dir = makeDir(t);
  const paused = slot(2, "B", {
    status: "paused",
    attempts: 1,
    nextRetryAt: 0,
    lastError: "timeout",
  });
  const sub = {
    id: "s1",
    name: "T",
    url: "http://example.test/sub",
    slotCount: 2,
    cursor: 0,
    slots: [slot(1, "A"), paused],
    nodes: [node("A"), node("B", { healthy: false })],
  };
  writeSubs(dir, sub);

  let probeOk = false;
  const probeNode = async () =>
    probeOk ? { ok: true, latencyMs: 9 } : { ok: false, latencyMs: 4, error: "ECONNREFUSED" };

  const failed = await retryPausedClashSlots({
    magpieDir: dir,
    probeNode,
    now: 10_000,
  });
  assert.equal(failed.resumed, 0);
  assert.equal(failed.retried, 1);
  let after = readClashSubscriptions(dir)[0];
  assert.equal(isPausedSlot(after.slots[1]), true);
  assert.equal(after.slots[1].attempts, 2);
  assert.equal(after.slots[1].nextRetryAt, 10_000 + 2 * 60_000);

  probeOk = true;
  const ok = await retryPausedClashSlots({
    magpieDir: dir,
    probeNode,
    now: 10_000 + 2 * 60_000,
  });
  assert.equal(ok.resumed, 1);
  after = readClashSubscriptions(dir)[0];
  assert.equal(isPausedSlot(after.slots[1]), false);
  assert.equal(after.slots[1].attempts, 0);
  assert.equal(after.slots[1].slotKey, "opencode-zen-free#02");
  assert.equal(after.slots[1].accountName, "[T] #02");
  const account = readZenFreeAccounts(dir).find((item) => item.slotKey === "opencode-zen-free#02");
  assert.ok(account);
  assert.equal(account.accountName, "[T] #02");
  const raw = JSON.parse(readFileSync(join(dir, "providers.json"), "utf8"));
  const entry = raw.providers.find((item) => item.id === "opencode-zen-free");
  assert.equal(entry.accountProxies["[t] #02"], "http://127.0.0.1:B");
});
