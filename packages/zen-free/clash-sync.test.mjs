import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { ZenFreePlugin } from "./index.mjs";
import { PROVIDER } from "./models.mjs";
import { clashSubscriptionSyncKey, readClashSubscriptionSyncKey } from "./clash-sync.mjs";
import { deleteClashSubscription, importOrUpdateClashSubscription, maintainDueClashSubscriptions, readClashSubscriptions, reconcileClashSubscriptionSync, refreshClashSubscriptions, rotateClashSubscriptions, updateClashSubscriptionSettings } from "./clash-subscriptions.mjs";
import { readAccountProxies, readZenFreeAccounts } from "./magpie-proxies.mjs";

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-clash-sync-"));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("zen-free-clash-sync-"));
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const probeNode = async () => ({ ok: true, latencyMs: 20 });

async function importedFixture(t) {
  const dir = makeDir(t);
  const source = join(dir, "subscription.json");
  writeFileSync(source, JSON.stringify({ proxies: [
    { name: "JP-01", type: "http", server: "192.0.2.1", port: 8080, username: "proxy-user", password: "proxy-secret" },
    { name: "US-01", type: "socks5", server: "192.0.2.2", port: 1080, username: "proxy-user", password: "proxy-secret" },
    { name: "SG-01", type: "http", server: "192.0.2.3", port: 8080 },
  ] }));
  const result = await importOrUpdateClashSubscription({ magpieDir: dir, url: source, name: "多设备订阅", slotCount: 2, probeNode });
  assert.equal(result.ok, true);
  return { dir, source, result };
}

function syncNativeFiles(from, to) {
  // These are the native sign-ins and provider data carried by Magpie. The
  // plugin's private subscription/cache/log files deliberately do not travel.
  for (const name of ["plugin-auth.json", "providers.json"]) writeFileSync(join(to, name), readFileSync(join(from, name)));
}

test("portable definitions live only in the private account key and reject malformed or oversized data", () => {
  const sub = { id: "s1", name: "测试", url: "https://example.test/private?token=sub-secret", filter: "US|JP", slotCount: 2, rotateEveryMin: 60, refreshEveryMin: 360, configUpdatedAt: 1000, nodes: [{ bindingProxyRef: "http://proxy-user:proxy-secret@192.0.2.1:80" }] };
  const key = clashSubscriptionSyncKey(sub);
  assert.ok(!key.includes("sub-secret"));
  const restored = readClashSubscriptionSyncKey(key);
  assert.equal(restored.url, sub.url);
  assert.equal(restored.filter, sub.filter);
  assert.equal(restored.configUpdatedAt, 1000);
  assert.equal(restored.portableSource, "");
  assert.equal(restored.nodes, undefined);
  assert.equal(readClashSubscriptionSyncKey("public"), null);
  assert.equal(readClashSubscriptionSyncKey("zen-clash-sync-v1:broken"), null);
  assert.equal(readClashSubscriptionSyncKey(clashSubscriptionSyncKey({ ...sub, slotCount: 51 })), null);
});

test("a new machine restores subscriptions from native sign-ins, re-probes locally, and rotates without the original local file", async (t) => {
  const { dir: first, source } = await importedFixture(t);
  const second = makeDir(t);
  const primary = readZenFreeAccounts(first).find((account) => account.auth.metadata.clashSlotIndex === 1);
  const carried = readClashSubscriptionSyncKey(primary.auth.key);
  assert.ok(carried);
  assert.equal(carried.name, "多设备订阅");
  assert.ok(carried.portableSource.includes("proxy-secret"));
  assert.ok(!JSON.stringify(primary.auth.metadata).includes("proxy-secret"));
  assert.ok(!JSON.stringify(primary.auth.metadata).includes(source));
  syncNativeFiles(first, second);
  unlinkSync(source);

  let [sub] = readClashSubscriptions(second);
  assert.equal(sub.id, carried.id);
  assert.equal(sub.slots.length, 2);
  assert.equal(sub.syncNeedsRefresh, true);
  assert.equal(sub.nodes.length, 0);
  assert.equal(sub.lastRefreshedAt, 0);
  assert.ok(sub.slots.every((slot) => !slot.exitIp), "the other machine's exit IP must be probed here");
  await reconcileClashSubscriptionSync({ magpieDir: second });
  const result = await maintainDueClashSubscriptions({ magpieDir: second, probeNode });
  assert.equal(result.refreshed, 1);
  [sub] = readClashSubscriptions(second);
  assert.equal(sub.syncNeedsRefresh, false);
  assert.equal(sub.nodes.length, 3);
  assert.equal(readZenFreeAccounts(second).length, 2);
  assert.equal(Object.keys(readAccountProxies(second).accountProxies).length, 2);
  assert.equal(readClashSubscriptionSyncKey(readZenFreeAccounts(second)[0].auth.key).id, carried.id);
  const keyBefore = readZenFreeAccounts(second)[0].auth.key;
  await rotateClashSubscriptions({ magpieDir: second });
  assert.equal(readZenFreeAccounts(second)[0].auth.key, keyBefore, "automatic rotation must not churn the portable definition");
  const subscriptionFile = join(second, "zen-free-subscriptions.json");
  await reconcileClashSubscriptionSync({ magpieDir: second });
  const stamp = statSync(subscriptionFile).mtimeMs;
  await reconcileClashSubscriptionSync({ magpieDir: second });
  assert.equal(statSync(subscriptionFile).mtimeMs, stamp, "unchanged definitions must not rewrite the state file");
});

test("existing subscriptions migrate automatically without changing slot identities or creating accounts", async (t) => {
  const { dir, result } = await importedFixture(t);
  const authPath = join(dir, "plugin-auth.json");
  const auth = JSON.parse(readFileSync(authPath, "utf8"));
  for (const entry of Object.values(auth)) entry.key = "public";
  writeFileSync(authPath, JSON.stringify(auth));
  const { syncKey, syncReady, configUpdatedAt, portableSource, ...legacy } = result.subscription;
  writeFileSync(join(dir, "zen-free-subscriptions.json"), JSON.stringify({ version: 1, subscriptions: [legacy] }));
  const before = readZenFreeAccounts(dir).map((account) => [account.slotKey, account.accountName]);
  await reconcileClashSubscriptionSync({ magpieDir: dir });
  const accounts = readZenFreeAccounts(dir);
  assert.deepEqual(accounts.map((account) => [account.slotKey, account.accountName]), before);
  assert.ok(readClashSubscriptionSyncKey(accounts[0].auth.key));
  assert.equal(accounts[1].auth.key, "public");
  assert.equal(readClashSubscriptions(dir)[0].syncReady, true);
});

test("settings changes restore on an existing machine and native deletion does not resurrect subscriptions", async (t) => {
  const { dir: first, result } = await importedFixture(t);
  const second = makeDir(t);
  syncNativeFiles(first, second);
  await reconcileClashSubscriptionSync({ magpieDir: second });
  await maintainDueClashSubscriptions({ magpieDir: second, probeNode });
  const updated = await updateClashSubscriptionSettings({ magpieDir: first, subscriptionId: result.subscription.id, name: "改名后的订阅", slotCount: 1, rotateEveryMin: 30, now: Date.now() + 1000 });
  assert.equal(updated.ok, true);
  syncNativeFiles(first, second);
  let [sub] = readClashSubscriptions(second);
  assert.equal(sub.name, "改名后的订阅");
  assert.equal(sub.slotCount, 1);
  assert.equal(sub.rotateEveryMin, 30);
  assert.equal(sub.syncNeedsRefresh, true);
  await reconcileClashSubscriptionSync({ magpieDir: second });
  await maintainDueClashSubscriptions({ magpieDir: second, probeNode });
  assert.equal(readZenFreeAccounts(second).length, 1);
  const deleted = await deleteClashSubscription({ magpieDir: first, subscriptionId: sub.id });
  assert.equal(deleted.ok, true);
  syncNativeFiles(first, second);
  assert.deepEqual(readClashSubscriptions(second), []);
  await reconcileClashSubscriptionSync({ magpieDir: second });
  assert.deepEqual(JSON.parse(readFileSync(join(second, "zen-free-subscriptions.json"), "utf8")).subscriptions, []);
  assert.deepEqual(readZenFreeAccounts(second), []);
});

test("an unreadable auth file never deletes local subscriptions", async (t) => {
  const { dir } = await importedFixture(t);
  await reconcileClashSubscriptionSync({ magpieDir: dir });
  writeFileSync(join(dir, "plugin-auth.json"), "broken JSON");
  writeFileSync(join(dir, "plugin-auth.json.bak"), "broken JSON");
  assert.equal(readClashSubscriptions(dir).length, 1);
});

test("the interactive import returns a portable private key accepted by the account loader", async (t) => {
  const { dir, source } = await importedFixture(t);
  const plugin = await ZenFreePlugin({ directory: dir, magpie: { account: () => PROVIDER } }, { disableClashScheduler: true, disableExitIpProbe: true, probeNode });
  const result = await plugin.auth.methods[3].authorize({ url: source, name: "多设备订阅", slotCount: "2", rotateEveryMin: "60" });
  assert.equal(result.type, "success");
  assert.ok(readClashSubscriptionSyncKey(result.key));
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: result.key, metadata: result.metadata }));
  assert.equal(typeof loader.fetch, "function");
  assert.ok(!JSON.stringify(result.metadata).includes("proxy-secret"));
});

test("URL subscriptions recover from sign-ins alone and use the current device's exit probe", async (t) => {
  const server = createServer((req, res) => {
    assert.equal(req.url, "/subscription?token=sync-source-secret");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proxies: [{ name: "Remote-01", type: "http", server: "192.0.2.1", port: 8080 }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const first = makeDir(t);
  const second = makeDir(t);
  const url = `http://127.0.0.1:${server.address().port}/subscription?token=sync-source-secret`;
  const result = await importOrUpdateClashSubscription({ magpieDir: first, url, name: "URL 订阅", slotCount: 1, probeNode, exitIpProbe: async () => ({ ok: true, ip: "198.51.100.1" }) });
  assert.equal(result.ok, true);
  writeFileSync(join(second, "plugin-auth.json"), readFileSync(join(first, "plugin-auth.json")));
  await reconcileClashSubscriptionSync({ magpieDir: second });
  let [sub] = readClashSubscriptions(second);
  assert.equal(sub.url, url);
  assert.equal(sub.slots[0].exitIp, "");
  const refreshed = await maintainDueClashSubscriptions({ magpieDir: second, probeNode, exitIpProbe: async () => ({ ok: true, ip: "203.0.113.2" }) });
  assert.equal(refreshed.refreshed, 1);
  [sub] = readClashSubscriptions(second);
  assert.equal(sub.slots[0].exitIp, "203.0.113.2");
  assert.equal(Object.keys(readAccountProxies(second).accountProxies).length, 1);
  assert.equal(sub.syncNeedsRefresh, false);
  assert.ok(!readFileSync(join(second, "zen-free-subscription-logs.json"), "utf8").includes("sync-source-secret"));
});

test("a changed local subscription file updates the portable definition for other machines", async (t) => {
  const { dir: first, source } = await importedFixture(t);
  const second = makeDir(t);
  syncNativeFiles(first, second);
  await reconcileClashSubscriptionSync({ magpieDir: second });
  await maintainDueClashSubscriptions({ magpieDir: second, probeNode });
  const before = readClashSubscriptions(second)[0].configUpdatedAt;
  writeFileSync(source, JSON.stringify({ proxies: [{ name: "New-node", type: "http", server: "192.0.2.10", port: 9090 }] }));
  const refreshed = await refreshClashSubscriptions({ magpieDir: first, probeNode, now: before + 1000 });
  assert.equal(refreshed.ok, true);
  syncNativeFiles(first, second);
  const [sub] = readClashSubscriptions(second);
  assert.equal(sub.configUpdatedAt, before + 1000);
  assert.match(sub.portableSource, /New-node/);
  assert.equal(sub.syncNeedsRefresh, true);
});
