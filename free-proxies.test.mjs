// P2: public free-proxy lists -> probed slots, one per egress address.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FAST_SOURCES,
  FREE_SOURCES,
  SLOW_SOURCES,
  collectFreeCandidates,
  freePoolDue,
  freePoolStatus,
  importFreeProxyPool,
  maintainFreePool,
  parseFreeProxyList,
  readFreePool,
  readSourceState,
  recordSourceFail,
  recordSourceSuccess,
  sourceUsable,
  sourcesForScope,
} from "./free-proxies.mjs";
import { readAccountProxies, readZenFreeAccounts } from "./magpie-proxies.mjs";
import { ZenFreePlugin } from "./index.mjs";

function makeMagpieDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-pool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "plugin-auth.json"), "{}\n");
  return dir;
}

function makeFakeClient(dir) {
  const authPath = join(dir, "plugin-auth.json");
  const read = () => JSON.parse(readFileSync(authPath, "utf8"));
  const write = (value) => writeFileSync(authPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return {
    auth: {
      async set({ path: { id }, body }) {
        write({ ...read(), [id]: body });
      },
      async remove({ path: { id } }) {
        const all = read();
        delete all[id];
        write(all);
      },
    },
  };
}

const POOL_LIST = ["1.1.1.1:8080", "2.2.2.2:8080", "3.3.3.3:8080", "4.4.4.4:8080", "# comment", "bad:port"].join("\n");

test("parseFreeProxyList keeps host:port lines, reads schemes, and maps socks4 onto the SOCKS5 transport", () => {
  const parsed = parseFreeProxyList(
    [
      "1.2.3.4:8080",
      "http://5.6.7.8:3128",
      "socks5://9.9.9.9:1080",
      "socks4://8.8.8.8:1080",
      "# a comment",
      "// another",
      "not a proxy",
      "1.2.3.4:99999",
      "1.2.3.4:abc",
    ].join("\r\n"),
    { protocol: "http" },
  );
  assert.deepEqual(
    parsed.map((item) => item.ref),
    ["http://1.2.3.4:8080", "http://5.6.7.8:3128", "socks5://9.9.9.9:1080", "socks5://8.8.8.8:1080"],
  );
  assert.equal(parsed[0].protocol, "http");
  assert.equal(parsed[2].protocol, "socks5");
  assert.deepEqual(parseFreeProxyList("", { protocol: "http" }), []);
});

test("source scopes add up and stay on disk-free constants", () => {
  assert.equal(sourcesForScope("fast").length, FAST_SOURCES.length);
  assert.equal(sourcesForScope("all").length, FREE_SOURCES.length);
  assert.equal(sourcesForScope("slow").length, SLOW_SOURCES.length);
  assert.equal(sourcesForScope("unknown").length, FAST_SOURCES.length);
  assert.equal(FREE_SOURCES.length, FAST_SOURCES.length + SLOW_SOURCES.length);
});

test("a source that keeps failing is dropped for a while and comes back on success", async (t) => {
  const dir = makeMagpieDir(t);
  const url = FAST_SOURCES[0].url;
  const now = Date.UTC(2026, 1, 4, 10, 0, 0);
  assert.equal(sourceUsable(readSourceState(dir), url, now), true, "an unknown source is usable");

  for (let i = 0; i < 4; i++) {
    const res = await recordSourceFail(dir, url, now);
    assert.equal(res.fails, i + 1);
  }
  assert.equal(sourceUsable(readSourceState(dir), url, now), true, "below the disable threshold");
  const disabled = await recordSourceFail(dir, url, now);
  assert.equal(disabled.fails, 5);
  assert.equal(sourceUsable(readSourceState(dir), url, now), false);
  assert.equal(sourceUsable(readSourceState(dir), url, disabled.disabledUntil + 1), true, "cooldown ends");

  const state = readSourceState(dir);
  assert.equal(typeof state.sources[url].fails, "number");
  await recordSourceSuccess(dir, url, now);
  const after = readSourceState(dir).sources[url];
  assert.equal(after.fails, 0);
  assert.equal(after.disabledUntil, 0);
});

test("collectFreeCandidates merges lists, dedupes addresses, and survives a dead source", async (t) => {
  const dir = makeMagpieDir(t);
  const now = Date.UTC(2026, 1, 4, 10, 0, 0);
  const answers = new Map([
    [FAST_SOURCES[0].url, POOL_LIST],
    [FAST_SOURCES[2].url, POOL_LIST],
  ]);
  const fetchImpl = async (url) => {
    const body = answers.get(url);
    if (!body) return new Response("nope", { status: 503 });
    return new Response(body, { status: 200 });
  };

  const collected = await collectFreeCandidates({
    magpieDir: dir,
    scope: "fast",
    maxCandidates: 100,
    fetchImpl,
    now,
    concurrency: 2,
  });
  assert.equal(collected.candidates.length, 4, "the same four addresses in two lists count once");
  assert.equal(collected.results.ok, 2);
  assert.equal(collected.results.failed, FAST_SOURCES.length - 2);
  const state = readSourceState(dir);
  assert.ok(Object.values(state.sources).some((entry) => entry.fails === 1), "a dead source is counted");

  const capped = await collectFreeCandidates({
    magpieDir: dir,
    scope: "fast",
    maxCandidates: 2,
    fetchImpl,
    now,
  });
  assert.equal(capped.candidates.length, 2, "the candidate cap bounds the probe run");
});

test("importFreeProxyPool builds one slot per egress address and a rebuild shrinks it in place", async (t) => {
  const dir = makeMagpieDir(t);
  const client = makeFakeClient(dir);
  const fetchImpl = async () => new Response(POOL_LIST, { status: 200 });
  const ipByHost = {
    "1.1.1.1": "203.0.113.1",
    "2.2.2.2": "203.0.113.1",
    "3.3.3.3": "198.51.100.9",
    "4.4.4.4": "198.51.100.9",
  };
  const probeNode = async () => ({ ok: true, latencyMs: 50 });
  const exitIpProbe = async (ref) => ({ ok: true, ip: ipByHost[new URL(ref).hostname], latencyMs: 20 });

  const imported = await importFreeProxyPool({
    magpieDir: dir,
    scope: "fast",
    slotCount: 5,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    returnPrimary: true,
    fetchImpl,
    probeNode,
    exitIpProbe,
  });

  assert.equal(imported.ok, true);
  assert.equal(imported.candidateCount, 8, "four addresses offered as both http and socks5");
  assert.equal(imported.healthyCount, 8, "every candidate copy answers its own probe");
  assert.equal(imported.distinctCount, 2, "two egress addresses out of four candidates");
  assert.equal(imported.slots.length, 2);

  // The primary account comes back to the host, so only the second slot is
  // persisted through the client; both are bound in providers.json.
  const accounts = readZenFreeAccounts(dir);
  assert.equal(accounts.length, 1);
  const bindings = readAccountProxies(dir).accountProxies;
  assert.deepEqual(Object.keys(bindings).sort(), ["[free] #01", "[free] #02"]);
  assert.ok(Object.values(bindings).every((ref) => /^(http|socks5):\/\/\d/.test(ref)));

  const pool = readFreePool(dir).pool;
  assert.equal(pool.slotCount, 5);
  assert.equal(pool.slots.length, 2);
  assert.deepEqual(
    pool.slots.map((slot) => slot.exitIp).sort(),
    ["198.51.100.9", "203.0.113.1"],
  );

  // A rebuild that only finds one address leaves one slot, and the other
  // account is released instead of lingering in plugin-auth.json.
  const fewer = await importFreeProxyPool({
    magpieDir: dir,
    scope: "fast",
    slotCount: 5,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    fetchImpl: async () => new Response("1.1.1.1:8080\n", { status: 200 }),
    probeNode,
    exitIpProbe,
  });
  assert.equal(fewer.ok, true);
  assert.equal(fewer.slots.length, 1);
  assert.equal(fewer.removed, 1);
  assert.deepEqual(Object.keys(readAccountProxies(dir).accountProxies), ["[free] #01"]);
  const released = readZenFreeAccounts(dir);
  assert.equal(released.length, 1, "the released slot is gone from plugin-auth.json");
  assert.equal(released[0].accountName, "[Free] #01");
  assert.equal(released[0].auth.metadata.freePoolExitIp, "203.0.113.1");
});

test("a failed pool fetch says why, and leaves the existing slots alone", async (t) => {
  const dir = makeMagpieDir(t);
  const failed = await importFreeProxyPool({
    magpieDir: dir,
    slotCount: 3,
    fetchImpl: async () => new Response("down", { status: 503 }),
    probeNode: async () => ({ ok: true, latencyMs: 10 }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /未能从公开代理列表取到任何节点/);
  assert.equal(readZenFreeAccounts(dir).length, 0);
  const recorded = readFreePool(dir).pool;
  assert.equal(recorded.slots.length, 0, "a failed first build records why it failed and no slots");
  assert.match(recorded.lastError, /未能从公开代理列表取到任何节点/);
  assert.ok(recorded.lastAttemptAt > 0);
  assert.equal(recorded.refreshEveryMin, 360, "the default rebuild interval is kept for the next attempt");
});

test("the free pool has a card action that rebuilds it with the saved scope", async (t) => {
  const dir = makeMagpieDir(t);
  const client = makeFakeClient(dir);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(POOL_LIST, { status: 200 });
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const ipByHost = {
    "1.1.1.1": "203.0.113.1",
    "2.2.2.2": "203.0.113.1",
    "3.3.3.3": "198.51.100.9",
    "4.4.4.4": "198.51.100.9",
  };
  const probeNode = async () => ({ ok: true, latencyMs: 50 });
  const exitIpProbe = async (ref) => ({ ok: true, ip: ipByHost[new URL(ref).hostname], latencyMs: 20 });

  const imported = await importFreeProxyPool({
    magpieDir: dir,
    scope: "fast",
    slotCount: 4,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    returnPrimary: true,
    probeNode,
    exitIpProbe,
  });
  assert.equal(imported.ok, true);

  const hooks = await ZenFreePlugin(
    { directory: dir, magpie: { cardActions: true, account: () => "opencode-zen-free" }, client },
    { disableClashScheduler: true, probeNode, exitIpProbe },
  );
  const auth = { type: "api", key: "public", accountId: "[Free] #01", metadata: imported.primary.auth.metadata };
  const usage = await hooks.auth.usage(async () => auth);
  assert.ok(usage.actions.some((action) => action.id === "refill-free"));
  assert.match(usage.plan, /Free pool 2\/4/);
  assert.match(usage.plan, /2 egress/);
  assert.match(usage.plan, /next rebuild in 6h/);

  const out = await hooks.auth.action(async () => auth, {}, { id: "refill-free" });
  assert.match(out.message, /Rebuilt 2 free-pool slot\(s\)/);
  assert.match(out.messages.zh, /重建 2 个免费池槽位/);
  assert.equal(JSON.parse(readFileSync(join(dir, "zen-free-free-pool.json"), "utf8")).pool.scope, "fast");

  const round = await hooks.auth.methods[5].ask({});
  assert.equal(round.key, "scope");
  assert.deepEqual(round.options.map((option) => option.value), ["fast", "all"]);
});

test("the free pool rebuilds itself when its interval is due, dropping dead nodes and taking new ones", async (t) => {
  const dir = makeMagpieDir(t);
  const client = makeFakeClient(dir);
  const t0 = Date.UTC(2026, 1, 4, 10, 0, 0);
  let list = "1.1.1.1:8080\n2.2.2.2:8080";
  const fetchImpl = async () => new Response(list, { status: 200 });
  const deadProbe = async (ref) =>
    /2\.2\.2\.2/.test(ref)
      ? { ok: false, latencyMs: 0, lastError: "HTTP 503" }
      : { ok: true, latencyMs: 40 };
  const exitIpProbe = async () => ({ ok: true, ip: "203.0.113.7", latencyMs: 10 });

  const built = await importFreeProxyPool({
    magpieDir: dir,
    slotCount: 2,
    refreshEveryMin: 60,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    fetchImpl,
    probeNode: deadProbe,
    exitIpProbe,
    now: t0,
  });
  assert.equal(built.ok, true);
  assert.equal(built.slots.length, 1, "the dead address never becomes a slot");
  assert.equal(readFreePool(dir).pool.refreshEveryMin, 60);

  const early = await maintainFreePool({ magpieDir: dir, now: t0 + 30 * 60_000, fetchImpl, probeNode: deadProbe, exitIpProbe });
  assert.equal(early.skipped, "not-due");
  assert.equal(freePoolDue(readFreePool(dir).pool, t0 + 30 * 60_000), false);
  assert.equal(freePoolDue(readFreePool(dir).pool, t0 + 61 * 60_000), true);

  list = "3.3.3.3:8080";
  const due = await maintainFreePool({
    magpieDir: dir,
    now: t0 + 61 * 60_000,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    fetchImpl,
    probeNode: async () => ({ ok: true, latencyMs: 20 }),
    exitIpProbe: async () => ({ ok: true, ip: "198.51.100.9", latencyMs: 10 }),
  });
  assert.equal(due.ok, true);
  assert.equal(due.slots.length, 1);

  const pool = readFreePool(dir).pool;
  assert.equal(pool.lastBuiltAt, t0 + 61 * 60_000);
  assert.equal(pool.lastAttemptAt, t0 + 61 * 60_000);
  assert.equal(pool.lastError, "");
  assert.equal(pool.slots[0].exitIp, "198.51.100.9", "the old address is replaced, not accumulated");

  const status = freePoolStatus(dir, t0 + 61 * 60_000);
  assert.equal(status.slots, 1);
  assert.equal(status.distinctAddresses, 1);
  assert.equal(status.due, false);
  assert.equal(status.dueAt, t0 + 121 * 60_000);
});

test("a failed scheduled rebuild keeps the live slots and waits one interval before retrying", async (t) => {  const dir = makeMagpieDir(t);
  const client = makeFakeClient(dir);
  const t0 = Date.UTC(2026, 1, 4, 10, 0, 0);
  const fetchImpl = async () => new Response(POOL_LIST, { status: 200 });
  const built = await importFreeProxyPool({
    magpieDir: dir,
    slotCount: 2,
    refreshEveryMin: 60,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    fetchImpl,
    probeNode: async () => ({ ok: true, latencyMs: 30 }),
    exitIpProbe: async () => ({ ok: true, ip: "203.0.113.7", latencyMs: 10 }),
    now: t0,
  });
  assert.equal(built.ok, true);
  const before = readFreePool(dir).pool.slots;

  const failed = await maintainFreePool({
    magpieDir: dir,
    now: t0 + 61 * 60_000,
    client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    fetchImpl: async () => new Response("down", { status: 503 }),
    probeNode: async () => ({ ok: true, latencyMs: 30 }),
    exitIpProbe: async () => ({ ok: true, ip: "203.0.113.7", latencyMs: 10 }),
  });
  assert.equal(failed.ok, false);

  const pool = readFreePool(dir).pool;
  assert.deepEqual(pool.slots, before, "a failed rebuild never drops working slots");
  assert.equal(pool.lastBuiltAt, t0, "the last good build time is untouched");
  assert.match(pool.lastError, /未能从公开代理列表取到任何节点/);
  assert.equal(pool.lastAttemptAt, t0 + 61 * 60_000);
  assert.equal(freePoolDue(pool, t0 + 62 * 60_000), false, "the failure pushes the next attempt out by one interval");
  assert.equal(freePoolDue(pool, t0 + 122 * 60_000), true);
});

test("loading a free-pool account kicks a due rebuild in the background", async (t) => {
  const dir = makeMagpieDir(t);
  const t0 = Date.UTC(2026, 1, 4, 10, 0, 0);
  writeFileSync(
    join(dir, "zen-free-free-pool.json"),
    JSON.stringify({
      version: 1,
      pool: {
        scope: "fast",
        slotCount: 1,
        maxCandidates: 20,
        refreshEveryMin: 60,
        slots: [],
        sources: {},
        lastBuiltAt: t0,
        lastAttemptAt: t0,
      },
    }),
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("1.1.1.1:8080", { status: 200 });
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const hooks = await ZenFreePlugin(
    {
      directory: dir,
      magpie: { cardActions: true, account: () => "opencode-zen-free" },
      client: makeFakeClient(dir),
    },
    {
      disableClashScheduler: true,
      probeNode: async () => ({ ok: true, latencyMs: 10 }),
      exitIpProbe: async () => ({ ok: true, ip: "203.0.113.7", latencyMs: 5 }),
    },
  );
  const auth = {
    type: "api",
    key: "public",
    accountId: "[Free] #01",
    metadata: { source: "free-pool", proxyId: "@px" },
  };
  await hooks.auth.loader(async () => auth);
  for (let i = 0; i < 40 && readFreePool(dir).pool.lastBuiltAt <= t0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const pool = readFreePool(dir).pool;
  assert.ok(pool.lastBuiltAt > t0, "a due pool is rebuilt when its account is used");
  assert.equal(pool.slots.length, 1);
  assert.equal(pool.lastError, "");
});
