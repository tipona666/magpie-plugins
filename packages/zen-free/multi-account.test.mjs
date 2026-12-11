import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  allocateAccountName,
  bindAccountProxies,
  describeAccountProxy,
  readAccountProxies,
  readMagpieProxies,
  sameZenFreeAccount,
  sanitizeProxyUrl,
  validateProxyAddress,
} from "./magpie-proxies.mjs";
import { ZenFreePlugin } from "./index.mjs";
import { sessionID } from "./provider.mjs";

function makeMagpieDir(t, { settings, providers, pluginAuth } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-magpie-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings !== undefined) {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  }
  if (providers !== undefined) {
    writeFileSync(join(dir, "providers.json"), JSON.stringify(providers, null, 2));
  }
  if (pluginAuth !== undefined) {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(pluginAuth, null, 2));
  }
  return dir;
}

function makeFakeHost(magpieDir, initialAuth = {}) {
  const authPath = join(magpieDir, "plugin-auth.json");
  if (!Object.keys(initialAuth).length && !readSafe(authPath)) {
    writeFileSync(authPath, "{}\n");
  } else if (Object.keys(initialAuth).length) {
    writeFileSync(authPath, JSON.stringify(initialAuth, null, 2) + "\n");
  }
  let currentSlot = "";
  const writes = [];
  const client = {
    auth: {
      async set({ path: p, body }) {
        const id = p?.id;
        const slot = id === "opencode-zen-free" && currentSlot ? currentSlot : id;
        const all = JSON.parse(readFileSync(authPath, "utf8"));
        all[slot] = body;
        writeFileSync(authPath, JSON.stringify(all, null, 2) + "\n");
        writes.push({ id, slot, body });
        return { data: true };
      },
    },
  };
  const input = {
    directory: magpieDir,
    worktree: magpieDir,
    client,
    magpie: {
      account: (provider) => (provider === "opencode-zen-free" ? currentSlot : provider),
      cardActions: true,
    },
  };
  return {
    input,
    writes,
    setCurrentSlot(slot) {
      currentSlot = slot;
    },
    readAuth() {
      return JSON.parse(readFileSync(authPath, "utf8"));
    },
    readProviders() {
      return JSON.parse(readFileSync(join(magpieDir, "providers.json"), "utf8"));
    },
    // Simulates host.js apiKey() + save() + settle()
    async runApiSignIn(hooks, methodIndex, inputs) {
      const allBefore = this.readAuth();
      const slot =
        !("opencode-zen-free" in allBefore)
          ? "opencode-zen-free"
          : `opencode-zen-free#${Math.random().toString(36).slice(2, 8)}`;
      currentSlot = slot;
      const result = await hooks.auth.methods[methodIndex].authorize(inputs);
      if (result.type !== "success") return result;
      const saved = { type: "api", key: result.key, ...(result.metadata ? { metadata: result.metadata } : {}) };
      const all = this.readAuth();
      all[slot] = saved;
      // Simplified settle() using hooks.auth.same
      const others = Object.keys(all).filter(
        (k) => k !== slot && (k === "opencode-zen-free" || k.startsWith("opencode-zen-free#")),
      );
      for (const k of others) {
        if (hooks.auth.same(saved, all[k]) === true) {
          all[k] = saved;
          delete all[slot];
          break;
        }
      }
      writeFileSync(authPath, JSON.stringify(all, null, 2) + "\n");
      return { type: "success", slot, all };
    },
  };
}

function readSafe(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

test("readMagpieProxies reads saved proxies, groups and SSH proxies without leaking passwords", (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "US-1", url: "http://1.2.3.4:8080", user: "alice", pass: "top-secret" },
        { id: "px2", name: "JP-SSH", url: "ssh://5.6.7.8:22", user: "root", key: "PRIVATE KEY" },
        {
          id: "pxg",
          name: "Auto Group",
          url: "http://1.2.3.4:8080",
          members: ["px1", "px2"],
          mode: "latency",
        },
      ],
      proxyNames: { pxold: "Old Node" },
      proxy: "@px1",
    },
  });
  const { proxies, proxyNames, globalProxy } = readMagpieProxies(dir);
  assert.equal(globalProxy, "@px1");
  assert.deepEqual(proxyNames, { pxold: "Old Node" });
  assert.equal(proxies.length, 3);
  assert.deepEqual(proxies[0], {
    id: "px1",
    ref: "@px1",
    name: "US-1",
    url: "http://1.2.3.4:8080",
    isGroup: false,
    memberCount: 0,
    mode: "",
    isSSH: false,
  });
  assert.equal(proxies[1].isSSH, true);
  assert.equal(proxies[2].isGroup, true);
  assert.equal(proxies[2].memberCount, 2);
  assert.equal(proxies[2].mode, "latency");
  const serialized = JSON.stringify(proxies);
  assert.ok(!serialized.includes("top-secret"));
  assert.ok(!serialized.includes("PRIVATE KEY"));
  assert.equal(sanitizeProxyUrl("http://user:pass@10.0.0.1:7890"), "http://10.0.0.1:7890");
});

test("validateProxyAddress mirrors Magpie proxy address rules", () => {
  assert.equal(validateProxyAddress("http://127.0.0.1:7890"), undefined);
  assert.equal(validateProxyAddress("socks5://10.0.0.2:1080"), undefined);
  assert.equal(validateProxyAddress("127.0.0.1:7890"), undefined);
  assert.ok(validateProxyAddress(""));
  assert.ok(validateProxyAddress("direct"));
  assert.ok(validateProxyAddress("@px1"));
  assert.ok(validateProxyAddress("ftp://10.0.0.1:21"));
});

test("single-account flow lists Magpie proxies dynamically, creates account, and binds providers.json", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "pxus", name: "US-1", url: "http://1.1.1.1:8080", user: "u", pass: "pw" },
        { id: "pxjp", name: "JP-1", url: "socks5://2.2.2.2:1080" },
      ],
    },
    providers: {
      providers: [{ id: "openai", name: "OpenAI", key: "sk-keep" }],
      groups: [{ id: "g1", name: "Main" }],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);

  const method = hooks.auth.methods[0];
  const p1 = await method.ask({});
  assert.equal(p1.type, "select");
  assert.equal(p1.key, "proxy");
  assert.deepEqual(
    p1.options.map((o) => o.value),
    ["@pxus", "@pxjp", "direct", "follow", "custom"],
  );
  assert.ok(!JSON.stringify(p1).includes("pw"), "password must never appear in prompt hints");

  const p2 = await method.ask({ proxy: "@pxus" });
  assert.equal(p2.type, "text");
  assert.equal(p2.key, "name");
  assert.equal(p2.placeholder, "US-1");

  assert.equal(await method.ask({ proxy: "@pxus", name: "" }), null);

  const r1 = await host.runApiSignIn(hooks, 0, { proxy: "@pxus", name: "" });
  assert.equal(r1.type, "success");

  // Add second account on the same proxy with blank name -> auto-deduplicates to "US-1 #2"
  const r2 = await host.runApiSignIn(hooks, 0, { proxy: "@pxus", name: "" });
  assert.equal(r2.type, "success");

  // Add a direct account with custom name
  const r3 = await host.runApiSignIn(hooks, 0, { proxy: "direct", name: "My Direct" });
  assert.equal(r3.type, "success");

  // Add a custom proxy account (credentials stay in providers.json, sanitized in plugin-auth.json)
  const pCustom = await method.ask({ proxy: "custom" });
  assert.equal(pCustom.key, "customProxy");
  const r4 = await host.runApiSignIn(hooks, 0, {
    proxy: "custom",
    customProxy: "http://bob:secret99@10.0.0.9:3128",
    name: "",
  });
  assert.equal(r4.type, "success");

  const authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 4);
  const names = Object.values(authAll)
    .map((a) => a.metadata.email)
    .sort();
  assert.deepEqual(names, ["10.0.0.9:3128", "My Direct", "US-1", "US-1 #2"]);
  assert.ok(!JSON.stringify(authAll).includes("secret99"), "custom proxy password must not be stored in plugin-auth.json");

  const providersDoc = host.readProviders();
  assert.equal(providersDoc.groups[0].id, "g1", "unrelated providers.json sections preserved");
  assert.equal(providersDoc.providers[0].key, "sk-keep", "other providers preserved");
  const zenEntry = providersDoc.providers.find((p) => p.id === "opencode-zen-free");
  assert.deepEqual(zenEntry.accountProxies, {
    "us-1": "@pxus",
    "us-1 #2": "@pxus",
    "my direct": "direct",
    "10.0.0.9:3128": "http://bob:secret99@10.0.0.9:3128",
  });
});

test("batch generation creates one account per Magpie proxy, binds all in providers.json, and is idempotent", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "HK-1", url: "http://10.1.0.1:8080" },
        { id: "px2", name: "JP-1", url: "http://10.1.0.2:8080" },
        { id: "px3", name: "SG-1", url: "socks5://10.1.0.3:1080" },
      ],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);

  const batch = hooks.auth.methods[1];
  const prompt = await batch.ask({});
  assert.equal(prompt.key, "scope");
  assert.deepEqual(
    prompt.options.map((o) => o.value),
    ["all", "all_with_direct"],
  );

  // First batch run generates all 3 accounts
  const first = await host.runApiSignIn(hooks, 1, { scope: "all" });
  assert.equal(first.type, "success");

  let authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 3);
  assert.deepEqual(
    Object.values(authAll)
      .map((a) => a.metadata.email)
      .sort(),
    ["HK-1", "JP-1", "SG-1"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "hk-1": "@px1",
    "jp-1": "@px2",
    "sg-1": "@px3",
  });

  // Re-running batch when all 3 exist does NOT create duplicates (even after proxy rename!)
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      proxies: [
        { id: "px1", name: "HK-Renamed", url: "http://10.1.0.1:8080" },
        { id: "px2", name: "JP-1", url: "http://10.1.0.2:8080" },
        { id: "px3", name: "SG-1", url: "socks5://10.1.0.3:1080" },
        { id: "px4", name: "US-New", url: "http://10.1.0.4:8080" },
      ],
    }),
  );
  const second = await host.runApiSignIn(hooks, 1, { scope: "all_with_direct" });
  assert.equal(second.type, "success");

  authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 5);
  assert.deepEqual(
    Object.values(authAll)
      .map((a) => a.metadata.email)
      .sort(),
    ["Direct", "HK-1", "JP-1", "SG-1", "US-New"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "hk-1": "@px1",
    "jp-1": "@px2",
    "sg-1": "@px3",
    "us-new": "@px4",
    direct: "direct",
  });

  // Re-running once more with no new proxies keeps exact count of 5
  const third = await host.runApiSignIn(hooks, 1, { scope: "all_with_direct" });
  assert.equal(third.type, "success");
  assert.equal(Object.keys(host.readAuth()).length, 5);
});

test("batch generation preserves an existing legacy bare public account without overwriting it", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "Node-A", url: "http://10.2.0.1:8080" },
        { id: "px2", name: "Node-B", url: "http://10.2.0.2:8080" },
      ],
    },
  });
  const host = makeFakeHost(dir, {
    "opencode-zen-free": { type: "api", key: "public" },
  });
  const hooks = await ZenFreePlugin(host.input);
  const res = await host.runApiSignIn(hooks, 1, { scope: "all" });
  assert.equal(res.type, "success");

  const authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 3);
  assert.deepEqual(authAll["opencode-zen-free"], { type: "api", key: "public" });
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "node-a": "@px1",
    "node-b": "@px2",
  });
});

test("batch generation fails gracefully when Magpie has no saved proxies", async (t) => {
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);
  assert.equal(await hooks.auth.methods[1].ask({}), null);
  const res = await hooks.auth.methods[1].authorize({});
  assert.equal(res.type, "failed");
  assert.match(res.error, /代理/);
});

test("usage shows live proxy label from providers.json and card action sync-proxies adds new proxies", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "Tokyo-1", url: "http://10.3.0.1:8080" },
        { id: "px2", name: "Osaka-2", url: "http://10.3.0.2:8080" },
      ],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);

  // Add first account manually
  await host.runApiSignIn(hooks, 0, { proxy: "@px1", name: "Tokyo-1" });
  const auth1 = host.readAuth()["opencode-zen-free"];

  const u1 = await hooks.auth.usage(async () => auth1);
  assert.equal(u1.plan, "OpenCode Zen Free · Tokyo-1");
  assert.deepEqual(u1.windows, []);
  assert.equal(u1.actions?.[0]?.id, "sync-proxies");

  // User changes proxy in Magpie UI (providers.json) -> usage reflects live proxy immediately!
  bindAccountProxies(dir, [{ accountName: "Tokyo-1", proxyRef: "@px2" }]);
  assert.equal(describeAccountProxy(dir, auth1), "Osaka-2");
  const u2 = await hooks.auth.usage(async () => auth1);
  assert.equal(u2.plan, "OpenCode Zen Free · Osaka-2");

  // Click card action sync-proxies -> creates missing proxy account (px1 since Tokyo-1 moved to px2!)
  host.setCurrentSlot("opencode-zen-free");
  const act = await hooks.auth.action(async () => auth1, {}, { id: "sync-proxies" });
  assert.match(act.message, /Added 1 proxy account/);
  assert.equal(Object.keys(host.readAuth()).length, 2);
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "tokyo-1": "@px2",
    "tokyo-1 (px1)": "@px1",
  });
});

test("providers.json collision with custom opencode-zen-free endpoint writes to opencode-zen-free-plugin", (t) => {
  const dir = makeMagpieDir(t, {
    providers: {
      providers: [{ id: "opencode-zen-free", chat: "https://custom.example/v1" }],
    },
  });
  bindAccountProxies(dir, [{ accountName: "US-1", proxyRef: "@px1" }]);
  const info = readAccountProxies(dir);
  assert.equal(info.magpieProviderId, "opencode-zen-free-plugin");
  assert.deepEqual(info.accountProxies, { "us-1": "@px1" });
});

test("providers.json refuses to overwrite corrupted JSON", (t) => {
  const dir = makeMagpieDir(t);
  writeFileSync(join(dir, "providers.json"), "{broken json");
  assert.throws(() => bindAccountProxies(dir, [{ accountName: "US-1", proxyRef: "@px1" }]), /cannot be parsed/);
  assert.equal(readFileSync(join(dir, "providers.json"), "utf8"), "{broken json");
});

test("per-account session scoping isolates generated sessions across IP accounts on failover", () => {
  const headers = new Headers({ "x-session-id": "conv-shared-failover" });
  const s1 = sessionID(headers, {}, "px1:us-1");
  const s1Again = sessionID(headers, {}, "px1:us-1");
  const s2 = sessionID(headers, {}, "px2:jp-1");
  const sBare = sessionID(headers, {});
  assert.equal(s1, s1Again);
  assert.notEqual(s1, s2);
  assert.notEqual(s1, sBare);
  assert.notEqual(s2, sBare);
});

test("sameZenFreeAccount and allocateAccountName enforce case-insensitive uniqueness", () => {
  assert.equal(
    sameZenFreeAccount(
      { type: "api", key: "public", metadata: { email: "US-1", source: "manual" } },
      { type: "api", key: "public", metadata: { email: "us-1", source: "manual" } },
    ),
    true,
  );
  assert.equal(
    sameZenFreeAccount(
      { type: "api", key: "public", metadata: { email: "US-1", source: "manual" } },
      { type: "api", key: "public" },
    ),
    false,
  );
  const used = new Set(["us-1"]);
  assert.equal(allocateAccountName("US-1", used), "US-1 #2");
  assert.equal(allocateAccountName("US-1", used, "px9"), "US-1 (px9)");
});
