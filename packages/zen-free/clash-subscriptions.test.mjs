import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeClashSubscriptionUsage,
  filterClashNodes,
  importOrUpdateClashSubscription,
  maintainDueClashSubscriptions,
  parseClashSubscription,
  parseSubscriptionUserinfo,
  probeProxyNode,
  probeProxyNodes,
  readClashSubscriptions,
  redactSubscriptionUrl,
  rotateClashSubscriptions,
} from "./clash-subscriptions.mjs";
import { ZenFreePlugin } from "./index.mjs";
import { readAccountProxies, readZenFreeAccounts, sameZenFreeAccount } from "./magpie-proxies.mjs";
import { readClashSubscriptionSyncKey } from "./clash-sync.mjs";

function makeMagpieDir(t, { settings } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-clash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings) {
    writeFileSync(join(dir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  }
  return dir;
}

function makeFakeHost(magpieDir, initialAuth = {}) {
  const authPath = join(magpieDir, "plugin-auth.json");
  let authStore = structuredClone(initialAuth);
  if (Object.keys(authStore).length > 0) {
    writeFileSync(authPath, `${JSON.stringify(authStore, null, 2)}\n`, "utf8");
  }
  const setCalls = [];
  const removeCalls = [];
  const toasts = [];
  const input = {
    directory: magpieDir,
    magpie: {
      account: (id) => id,
      cardActions: true,
    },
    client: {
      auth: {
        set: async ({ path: { id }, body }) => {
          setCalls.push({ id, body });
          authStore = { ...authStore, [id]: body };
          writeFileSync(authPath, `${JSON.stringify(authStore, null, 2)}\n`, "utf8");
        },
        remove: async ({ path: { id } }) => {
          removeCalls.push(id);
          delete authStore[id];
          writeFileSync(authPath, `${JSON.stringify(authStore, null, 2)}\n`, "utf8");
        },
      },
      tui: {
        showToast: async (opts) => {
          toasts.push(opts?.body ?? opts);
        },
      },
    },
  };
  return {
    input,
    setCalls,
    removeCalls,
    toasts,
    readAuth: () => JSON.parse(readFileSync(authPath, "utf8")),
    savePrimary: (slotKey, res) => {
      authStore = {
        ...authStore,
        [slotKey]: { type: "api", key: res.key, metadata: res.metadata },
      };
      writeFileSync(authPath, `${JSON.stringify(authStore, null, 2)}\n`, "utf8");
    },
  };
}

// Start a real local HTTP forward proxy requiring optional Basic Auth
async function startHttpProxy(t, { user = "", pass = "", failStatus = 0, delayMs = 0 } = {}) {
  const expectedAuth =
    user || pass ? `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` : "";
  const server = http.createServer((req, res) => {
    if (expectedAuth && req.headers["proxy-authorization"] !== expectedAuth) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' });
      res.end("auth required");
      return;
    }
    if (failStatus) {
      res.writeHead(failStatus);
      res.end("upstream failure");
      return;
    }
    const forward = () => {
      const target = new URL(req.url);
      const up = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: target.pathname + target.search,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      up.on("error", () => {
        res.writeHead(502);
        res.end("bad gateway");
      });
      req.pipe(up);
    };
    if (delayMs > 0) setTimeout(forward, delayMs);
    else forward();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}

// Start a real local SOCKS5 proxy supporting optional RFC 1929 username/password auth
async function startSocks5Proxy(t, { user = "", pass = "" } = {}) {
  const requireAuth = Boolean(user || pass);
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});

    let stage = "greeting";
    let buf = Buffer.alloc(0);

    const processBuf = () => {
      while (true) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (requireAuth) {
            if (!methods.includes(0x02)) {
              sock.end(Buffer.from([0x05, 0xff]));
              return;
            }
            sock.write(Buffer.from([0x05, 0x02]));
            stage = "auth";
          } else {
            sock.write(Buffer.from([0x05, 0x00]));
            stage = "connect";
          }
        } else if (stage === "auth") {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const u = buf.subarray(2, 2 + ulen).toString("utf8");
          const plen = buf[2 + ulen];
          if (buf.length < 2 + ulen + 1 + plen) return;
          const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
          buf = buf.subarray(3 + ulen + plen);
          if (u !== user || p !== pass) {
            sock.end(Buffer.from([0x01, 0x01]));
            return;
          }
          sock.write(Buffer.from([0x01, 0x00]));
          stage = "connect";
        } else if (stage === "connect") {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host = "";
          let addrEnd = 4;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            addrEnd = 8;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            const dlen = buf[4];
            if (buf.length < 5 + dlen + 2) return;
            host = buf.subarray(5, 5 + dlen).toString("utf8");
            addrEnd = 5 + dlen;
          } else {
            sock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const port = buf.readUInt16BE(addrEnd);
          const rest = buf.subarray(addrEnd + 2);
          buf = Buffer.alloc(0);
          stage = "tunnel";

          const upstream = net.connect(port, host, () => {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length) upstream.write(rest);
            sock.pipe(upstream);
            upstream.pipe(sock);
          });
          sockets.add(upstream);
          upstream.on("close", () => sockets.delete(upstream));
          upstream.on("error", () => sock.destroy());
          return;
        } else {
          return;
        }
      }
    };

    sock.on("data", (chunk) => {
      if (stage === "tunnel") return;
      buf = Buffer.concat([buf, chunk]);
      processBuf();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return server.address().port;
}

test("parseClashSubscription parses Clash YAML (block + flow), Subscription-Userinfo, Base64, JSON and skips non-HTTP/SOCKS5 nodes", () => {
  const yaml = [
    "port: 7890",
    "proxies:",
    '  - name: "剩余流量：85.2 GB"',
    "    type: vmess",
    "    server: 1.1.1.1",
    "    port: 443",
    "    ws-opts:",
    "      path: /ws",
    '  - name: "套餐到期：2027-06-30"',
    "    type: trojan",
    "    server: 1.1.1.2",
    "    port: 443",
    '  - name: "US-HTTP-01"',
    "    type: http",
    "    server: 10.0.0.1",
    "    port: 8080",
    "    username: alice",
    '    password: "p:1=secret"',
    '  - name: "US-HTTPS-02"',
    "    type: http",
    "    server: 10.0.0.2",
    "    port: 8443",
    "    tls: true",
    '  - { name: "JP-SOCKS-01", type: socks5, server: 10.0.0.3, port: 1080, username: bob, password: "b,2" }',
    '  - { name: "Skip-Hy2", type: hysteria2, server: 10.0.0.4, port: 443, password: xyz }',
    "proxy-groups:",
    "  - name: Auto",
    "    type: select",
  ].join("\n");

  const parsed = parseClashSubscription(yaml, {
    userinfoHeader: "upload=1073741824; download=2147483648; total=10737418240; expire=1798761600",
  });
  assert.equal(parsed.format, "clash-yaml");
  assert.equal(parsed.skippedNonHttpCount, 3);
  assert.equal(parsed.nodes.length, 3);
  assert.deepEqual(parsed.userinfo, {
    upload: 1073741824,
    download: 2147483648,
    total: 10737418240,
    expire: 1798761600,
  });
  assert.equal(parsed.nodes[0].name, "US-HTTP-01");
  assert.equal(parsed.nodes[0].bindingProxyRef, "http://alice:p%3A1%3Dsecret@10.0.0.1:8080");
  assert.equal(parsed.nodes[0].storedProxyRef, "http://10.0.0.1:8080");
  assert.equal(parsed.nodes[1].bindingProxyRef, "https://10.0.0.2:8443");
  assert.equal(parsed.nodes[2].name, "JP-SOCKS-01");
  assert.equal(parsed.nodes[2].bindingProxyRef, "socks5://bob:b,2@10.0.0.3:1080");
  assert.equal(decodeURIComponent(new URL(parsed.nodes[2].bindingProxyRef).password), "b,2");

  // Fallback expire date parsed from info-node when header is missing
  const noHeader = parseClashSubscription(yaml);
  assert.equal(noHeader.userinfo.expire, Math.floor(Date.UTC(2027, 5, 30, 23, 59, 59) / 1000));

  // Base64 subscription with mixed supported & unsupported share URIs
  const rawB64Lines = [
    "http://u1:p1@10.1.0.1:8080#Node-HTTP",
    `socks://${Buffer.from("u2:p2@10.1.0.2:1080").toString("base64")}#Node-SocksB64`,
    "vmess://eyJhZGQiOiIxLjEuMS4xIn0=#SkipVmess",
    "trojan://pass@1.1.1.2:443#SkipTrojan",
  ].join("\n");
  const b64Parsed = parseClashSubscription(Buffer.from(rawB64Lines).toString("base64"));
  assert.equal(b64Parsed.format, "base64");
  assert.equal(b64Parsed.nodes.length, 2);
  assert.equal(b64Parsed.skippedNonHttpCount, 2);
  assert.equal(b64Parsed.nodes[0].bindingProxyRef, "http://u1:p1@10.1.0.1:8080");
  assert.equal(b64Parsed.nodes[1].bindingProxyRef, "socks5://u2:p2@10.1.0.2:1080");

  // Userinfo parser & URL redaction
  assert.equal(parseSubscriptionUserinfo(""), null);
  assert.equal(
    redactSubscriptionUrl("https://u:p@sub.example.com/api/sub?token=secret123"),
    "https://sub.example.com/api/sub?...",
  );
});

test("filterClashNodes auto-excludes info nodes and applies include/exclude keyword rules", () => {
  const nodes = [
    { name: "剩余流量：100 GB" },
    { name: "套餐到期：2027-01-01" },
    { name: "US-LosAngeles-01" },
    { name: "US-NewYork-02" },
    { name: "JP-Tokyo-01" },
    { name: "HK-HighRate-01" },
  ];
  assert.deepEqual(
    filterClashNodes(nodes, "").map((n) => n.name),
    ["US-LosAngeles-01", "US-NewYork-02", "JP-Tokyo-01", "HK-HighRate-01"],
  );
  assert.deepEqual(
    filterClashNodes(nodes, "US|JP -NewYork").map((n) => n.name),
    ["US-LosAngeles-01", "JP-Tokyo-01"],
  );
});

test("probeProxyNodes tests real HTTP (Basic Auth) and SOCKS5 (RFC 1929 Auth) proxies and rejects broken/hanging ones", async (t) => {
  // Mock Zen /v1/models endpoint
  const zenServer = http.createServer((req, res) => {
    if (req.url === "/v1/models" && req.headers.authorization === "Bearer public") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "big-pickle" }] }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  zenServer.listen(0, "127.0.0.1");
  await once(zenServer, "listening");
  t.after(() => {
    zenServer.closeAllConnections();
    zenServer.close();
  });
  const targetUrl = `http://127.0.0.1:${zenServer.address().port}/v1/models`;

  const httpPort = await startHttpProxy(t, { user: "hu", pass: "hp" });
  const socksPort = await startSocks5Proxy(t, { user: "su", pass: "sp" });
  const badPort = await startHttpProxy(t, { failStatus: 502 });

  // Hanging blackhole socket
  const bhSockets = new Set();
  const blackhole = net.createServer((s) => {
    bhSockets.add(s);
    s.on("close", () => bhSockets.delete(s));
  });
  blackhole.listen(0, "127.0.0.1");
  await once(blackhole, "listening");
  t.after(() => {
    for (const s of bhSockets) s.destroy();
    blackhole.close();
  });

  const probed = await probeProxyNodes(
    [
      { name: "OK-HTTP", bindingProxyRef: `http://hu:hp@127.0.0.1:${httpPort}` },
      { name: "BadAuth-HTTP", bindingProxyRef: `http://hu:wrong@127.0.0.1:${httpPort}` },
      { name: "OK-SOCKS5", bindingProxyRef: `socks5://su:sp@127.0.0.1:${socksPort}` },
      { name: "BadAuth-SOCKS5", bindingProxyRef: `socks5://su:wrong@127.0.0.1:${socksPort}` },
      { name: "Fail-502", bindingProxyRef: `http://127.0.0.1:${badPort}` },
      { name: "Blackhole", bindingProxyRef: `http://127.0.0.1:${blackhole.address().port}` },
    ],
    targetUrl,
    { timeoutMs: 400, concurrency: 4 },
  );

  const byName = Object.fromEntries(probed.map((p) => [p.name, p]));
  assert.equal(byName["OK-HTTP"].healthy, true);
  assert.ok(byName["OK-HTTP"].latencyMs >= 1);
  assert.equal(byName["OK-SOCKS5"].healthy, true);
  assert.ok(byName["OK-SOCKS5"].latencyMs >= 1);
  assert.equal(byName["BadAuth-HTTP"].healthy, false);
  assert.equal(byName["BadAuth-SOCKS5"].healthy, false);
  assert.equal(byName["Fail-502"].healthy, false);
  assert.equal(byName["Blackhole"].healthy, false);
});

test("Clash subscription method 4 creates fixed slots, displays expiry & traffic, rotates in place, and runs scheduled maintenance without touching settings.json", async (t) => {
  const initialSettings = {
    proxies: [{ id: "pxkeep", name: "GlobalKeep", url: "http://99.99.99.99:8080" }],
  };
  const dir = makeMagpieDir(t, { settings: initialSettings });
  const host = makeFakeHost(dir);

  // Mock Zen /v1/models
  const zenServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "big-pickle" }] }));
  });
  zenServer.listen(0, "127.0.0.1");
  await once(zenServer, "listening");
  t.after(() => {
    zenServer.closeAllConnections();
    zenServer.close();
  });

  // 4 healthy proxies + 1 broken proxy
  const p1 = await startHttpProxy(t, { user: "u1", pass: "sec1", delayMs: 5 });
  const p2 = await startSocks5Proxy(t, { user: "u2", pass: "sec2" });
  const p3 = await startHttpProxy(t, { user: "u3", pass: "sec3", delayMs: 15 });
  const p4 = await startSocks5Proxy(t, { user: "u4", pass: "sec4" });
  const pDead = await startHttpProxy(t, { failStatus: 503 });

  const futureExpire = Math.floor(Date.now() / 1000) + 86400 * 30;
  const expiredTs = Math.floor(Date.now() / 1000) - 86400;
  let subVersion = 1;

  const subServer = http.createServer((req, res) => {
    if (req.url?.startsWith("/sub-a")) {
      res.writeHead(200, {
        "content-type": "text/yaml; charset=utf-8",
        "profile-title": `base64:${Buffer.from("住宅订阅A").toString("base64")}`,
        "subscription-userinfo": `upload=1073741824; download=2147483648; total=10737418240; expire=${futureExpire}`,
      });
      res.end(
        [
          "proxies:",
          `  - { name: "US-01", type: http, server: 127.0.0.1, port: ${p1}, username: u1, password: sec1 }`,
          `  - { name: "US-02", type: socks5, server: 127.0.0.1, port: ${p2}, username: u2, password: sec2 }`,
          `  - { name: "JP-01", type: http, server: 127.0.0.1, port: ${p3}, username: u3, password: sec3 }`,
          `  - { name: "JP-02", type: socks5, server: 127.0.0.1, port: ${p4}, username: u4, password: sec4 }`,
          `  - { name: "HK-Excluded", type: http, server: 127.0.0.1, port: ${p1} }`,
          `  - { name: "US-Dead", type: http, server: 127.0.0.1, port: ${pDead} }`,
          `  - { name: "Skip-Vless", type: vless, server: 1.2.3.4, port: 443 }`,
          ...(subVersion >= 2
            ? [`  - { name: "SG-New", type: http, server: 127.0.0.1, port: ${p1}, username: u1, password: sec1 }`]
            : []),
        ].join("\n"),
      );
      return;
    }
    if (req.url?.startsWith("/sub-expired")) {
      res.writeHead(200, {
        "content-type": "text/yaml; charset=utf-8",
        "subscription-userinfo": `upload=5368709120; download=5368709120; total=10737418240; expire=${expiredTs}`,
      });
      res.end(`proxies:\n  - { name: "Old-01", type: http, server: 127.0.0.1, port: ${p1}, username: u1, password: sec1 }\n`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  subServer.listen(0, "127.0.0.1");
  await once(subServer, "listening");
  t.after(() => {
    subServer.closeAllConnections();
    subServer.close();
  });

  const subPort = subServer.address().port;
  const hooks = await ZenFreePlugin(host.input, {
    baseURL: `http://127.0.0.1:${zenServer.address().port}/v1`,
    disableClashScheduler: true,
        disableExitIpProbe: true,
    probeTimeoutMs: 2_000,
  });

  // Walk interactive prompts of Method 4 (index 3)
  const method = hooks.auth.methods[3];
  assert.equal((await method.ask({})).key, "url");
  assert.equal((await method.ask({ url: `http://127.0.0.1:${subPort}/sub-a?token=supersecret` })).key, "name");
  assert.equal((await method.ask({ url: "x", name: "" })).key, "slotCount");
  assert.equal((await method.ask({ url: "x", name: "", slotCount: "2" })).key, "filter");
  assert.equal((await method.ask({ url: "x", name: "", slotCount: "2", filter: "-HK" })).key, "rotateEveryMin");
  assert.equal(await method.ask({ url: "x", name: "", slotCount: "2", filter: "-HK", rotateEveryMin: "30" }), null);

  // Import Sub A with 2 fixed slots out of 4 healthy nodes
  const resA = await method.authorize({
    url: `http://127.0.0.1:${subPort}/sub-a?token=supersecret`,
    name: "",
    slotCount: "2",
    filter: "-HK",
    rotateEveryMin: "30",
  });
  assert.equal(resA.type, "success");
  host.savePrimary("opencode-zen-free", resA);

  // settings.json global proxies must stay completely untouched!
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), initialSettings);

  // Display metadata never carries secrets; the source is carried only by
  // slot 1's private key for Magpie's opt-in encrypted sign-in backup.
  const authRaw = readFileSync(join(dir, "plugin-auth.json"), "utf8");
  assert.ok(!authRaw.includes("supersecret"), "subscription token must not leak into plugin-auth.json");
  assert.ok(!authRaw.includes("sec1") && !authRaw.includes("sec2") && !authRaw.includes("sec3") && !authRaw.includes("sec4"));
  const accounts1 = readZenFreeAccounts(dir);
  assert.match(readClashSubscriptionSyncKey(accounts1[0].auth.key).url, /token=supersecret/);
  assert.ok(accounts1.every((account) => !JSON.stringify(account.auth.metadata).includes("supersecret")));
  assert.equal(accounts1.length, 2);
  assert.deepEqual(
    accounts1.map((a) => a.accountName).sort(),
    ["[住宅订阅A] #01", "[住宅订阅A] #02"],
  );

  const initialBindings = { ...readAccountProxies(dir).accountProxies };
  const initialPair = [initialBindings["[住宅订阅a] #01"], initialBindings["[住宅订阅a] #02"]];
  assert.ok(initialPair[0] && initialPair[1]);
  assert.notEqual(initialPair[0], initialPair[1]);

  // Usage card shows expiry (`until`), traffic window, balance, node name + latency; channel actions now live on the plugin page, not on cards
  const usage1 = await hooks.auth.usage(async () => accounts1[0].auth);
  assert.equal(usage1.until, new Date(futureExpire * 1000).toISOString());
  assert.match(usage1.plan, /住宅订阅A/);
  assert.match(usage1.plan, /可用 4\/5/);
  assert.match(usage1.balance, /剩余 7 \/ 10 GB/);
  assert.equal(usage1.windows.length, 1);
  assert.equal(usage1.windows[0].name, "订阅流量");
  assert.equal(usage1.windows[0].used, 30);
  assert.equal(usage1.actions, undefined);

  // No account carries card actions any more: with 30+ rows the same menu
  // under every account was noise, and channel commands belong on the page.
  const usage2 = await hooks.auth.usage(async () => accounts1[1].auth);
  assert.equal(usage2.actions, undefined);

  // Click card action "rotate-clash" -> SAME 2 fixed accounts, NEW pair of healthy proxies in place!
  const rotAction = await hooks.auth.action(async () => accounts1[0].auth, {}, { id: "rotate-clash" });
  assert.match(rotAction.messages.zh, /已轮转 1 个订阅共 2 个槽位/);
  const accountsAfterRot = readZenFreeAccounts(dir);
  assert.equal(accountsAfterRot.length, 2, "rotation must update fixed slots in place, never create duplicates");
  const rotatedBindings = readAccountProxies(dir).accountProxies;
  const rotatedPair = [rotatedBindings["[住宅订阅a] #01"], rotatedBindings["[住宅订阅a] #02"]];
  assert.notEqual(rotatedPair[0], initialPair[0], "slot #01 should rotate to a different node");
  assert.notEqual(rotatedPair[1], initialPair[1], "slot #02 should rotate to a different node");
  assert.ok(!initialPair.includes(rotatedPair[0]) && !initialPair.includes(rotatedPair[1]));

  // sameZenFreeAccount matches fixed slots by clashSubId + clashSlotIndex even after proxyId rotated
  assert.equal(
    sameZenFreeAccount(accountsAfterRot[0].auth, accounts1[0].auth),
    true,
    "rotated slot must still be recognized as the same account",
  );
  assert.equal(
    sameZenFreeAccount(accountsAfterRot[0].auth, accountsAfterRot[1].auth),
    false,
    "two different slots of the same subscription must stay distinct",
  );

  // Periodic maintenance: when rotateEveryMin (30m) elapsed -> rotates back to initial batch
  const subRecord = readClashSubscriptions(dir)[0];
  const maintRot = await maintainDueClashSubscriptions({
    magpieDir: dir,
    baseURL: `http://127.0.0.1:${zenServer.address().port}/v1`,
    client: host.input.client,
    isMagpieHost: true,
    now: subRecord.lastRotatedAt + 31 * 60_000,
  });
  assert.equal(maintRot.rotated, 1);
  assert.equal(maintRot.refreshed, 0);
  const bindingsAfterSchedRot = readAccountProxies(dir).accountProxies;
  assert.equal(bindingsAfterSchedRot["[住宅订阅a] #01"], initialPair[0]);

  // Periodic maintenance: when refreshEveryMin (360m) elapsed -> re-fetches subscription & probes
  subVersion = 2;
  const maintRef = await maintainDueClashSubscriptions({
    magpieDir: dir,
    baseURL: `http://127.0.0.1:${zenServer.address().port}/v1`,
    client: host.input.client,
    isMagpieHost: true,
    now: subRecord.lastRefreshedAt + 361 * 60_000,
  });
  assert.equal(maintRef.refreshed, 1);

  // Import a second expired subscription -> verify multi-subscription support & expired warning
  const resB = await method.authorize({
    url: `http://127.0.0.1:${subPort}/sub-expired`,
    name: "过期测试",
    slotCount: "1",
    filter: "",
    rotateEveryMin: "0",
  });
  assert.equal(resB.type, "success");
  host.savePrimary("opencode-zen-free#exp01", resB);
  assert.equal(readClashSubscriptions(dir).length, 2);

  const expiredUsage = describeClashSubscriptionUsage(dir, { metadata: resB.metadata });
  assert.equal(expiredUsage.until, new Date(expiredTs * 1000).toISOString());
  assert.match(expiredUsage.plan, /订阅已到期/);
  assert.match(expiredUsage.error, /已于/);
  assert.equal(expiredUsage.balance, "已到期");

  // Method 5 (Subscription Group Manager): list both subscriptions, grow/shrink/rename Sub A, and delete via card action + Method 5
  const manage = hooks.auth.methods[4];
  const subPicker = await manage.ask({});
  assert.equal(subPicker.key, "subId");
  assert.equal(subPicker.options.length, 2);
  assert.match(subPicker.options[0].labels.zh, /\[住宅订阅A\]/);
  assert.match(subPicker.options[1].labels.zh, /\[过期测试\]（已到期/);

  const opPicker = await manage.ask({ subId: subRecord.id });
  assert.equal(opPicker.key, "operation");
  assert.deepEqual(
    opPicker.options.map((o) => o.value),
    ["edit", "rotate", "refresh", "delete"],
  );

  // Grow Sub A from 2 -> 4 slots AND rename to "主力池"
  const growRes = await manage.authorize({
    subId: subRecord.id,
    operation: "edit",
    name: "主力池",
    slotCount: "4",
    filter: "",
    rotateEveryMin: "45",
  });
  assert.equal(growRes.type, "success");
  host.savePrimary("opencode-zen-free#grow", growRes);
  const subAAccountsGrown = readZenFreeAccounts(dir).filter(
    (a) => a.auth.metadata?.clashSubId === subRecord.id,
  );
  assert.equal(subAAccountsGrown.length, 4);
  assert.deepEqual(
    subAAccountsGrown.map((a) => a.accountName).sort(),
    ["[主力池] #01", "[主力池] #02", "[主力池] #03", "[主力池] #04"],
  );
  const proxiesAfterRename = readAccountProxies(dir).accountProxies;
  assert.equal(proxiesAfterRename["[住宅订阅a] #01"], undefined, "old renamed account proxy must be unbound");
  assert.ok(proxiesAfterRename["[主力池] #01"] && proxiesAfterRename["[主力池] #04"]);

  // Shrink Sub A from 4 -> 2 slots -> slots #03 & #04 must be removed from plugin-auth.json & providers.json!
  const shrinkRes = await manage.authorize({
    subId: subRecord.id,
    operation: "edit",
    name: "",
    slotCount: "2",
    filter: "",
    rotateEveryMin: "",
  });
  assert.equal(shrinkRes.type, "success");
  const subAAccountsShrunk = readZenFreeAccounts(dir).filter(
    (a) => a.auth.metadata?.clashSubId === subRecord.id,
  );
  assert.equal(subAAccountsShrunk.length, 2, "shrinking slotCount must prune excess slot accounts");
  const proxiesAfterShrink = readAccountProxies(dir).accountProxies;
  assert.equal(proxiesAfterShrink["[主力池] #03"], undefined);
  assert.equal(proxiesAfterShrink["[主力池] #04"], undefined);
  assert.ok(proxiesAfterShrink["[主力池] #01"] && proxiesAfterShrink["[主力池] #02"]);

  // Delete Sub A completely via card action "remove-clash" -> Sub A accounts gone, Sub B untouched!
  const delAction = await hooks.auth.action(
    async () => subAAccountsShrunk[0].auth,
    {},
    { id: "remove-clash" },
  );
  assert.match(delAction.messages.zh, /已删除 Clash 订阅「主力池」及其全部 2 个槽位账号/);
  assert.equal(
    readZenFreeAccounts(dir).filter((a) => a.auth.metadata?.clashSubId === subRecord.id).length,
    0,
  );
  assert.equal(readAccountProxies(dir).accountProxies["[主力池] #01"], undefined);
  assert.equal(readClashSubscriptions(dir).length, 1);

  // Delete remaining Sub B via Method 5 -> returns non-success (no ghost account) + emits success toast!
  const subBId = readClashSubscriptions(dir)[0].id;
  const delMethodRes = await manage.authorize({ subId: subBId, operation: "delete" });
  assert.equal(delMethodRes.type, "failed");
  assert.match(delMethodRes.error, /已删除 Clash 订阅「过期测试」/);
  assert.equal(host.toasts.length, 1);
  assert.equal(host.toasts[0].variant, "success");
  assert.equal(readClashSubscriptions(dir).length, 0);
  assert.equal(readZenFreeAccounts(dir).length, 0);
  assert.deepEqual(readAccountProxies(dir).accountProxies, {});
});

test("Clash subscriptions enforce strict 1-to-1 unique node allocation across max-slot increases, refreshes, and node drops/recoveries", async (t) => {
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const host = makeFakeHost(dir);

  const zenServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "big-pickle" }] }));
  });
  zenServer.listen(0, "127.0.0.1");
  await once(zenServer, "listening");
  t.after(() => {
    zenServer.closeAllConnections();
    zenServer.close();
  });

  const p1 = await startHttpProxy(t);
  const p2 = await startHttpProxy(t);
  const p3 = await startHttpProxy(t);
  const p4 = await startHttpProxy(t);
  let activeNodes = [
    { name: "N1", port: p1 },
    { name: "N2", port: p2 },
    { name: "N3", port: p3 },
    { name: "N4", port: p4 },
  ];

  const subServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/yaml; charset=utf-8" });
    res.end(
      [
        "proxies:",
        ...activeNodes.map((n) => `  - { name: "${n.name}", type: http, server: 127.0.0.1, port: ${n.port} }`),
      ].join("\n"),
    );
  });
  subServer.listen(0, "127.0.0.1");
  await once(subServer, "listening");
  t.after(() => {
    subServer.closeAllConnections();
    subServer.close();
  });

  const subUrl = `http://127.0.0.1:${subServer.address().port}/sub`;
  const hooks = await ZenFreePlugin(host.input, {
    baseURL: `http://127.0.0.1:${zenServer.address().port}/v1`,
    disableClashScheduler: true,
        disableExitIpProbe: true,
    probeTimeoutMs: 2_000,
  });

  // 1. Start with 4 healthy nodes & slotCount=4 -> 4 unique accounts
  const imp = await hooks.auth.methods[3].authorize({
    url: subUrl,
    name: "UniquePool",
    slotCount: "4",
    filter: "",
    rotateEveryMin: "60",
  });
  assert.equal(imp.type, "success");
  host.savePrimary("opencode-zen-free", imp);
  const subId = readClashSubscriptions(dir)[0].id;
  assert.equal(readZenFreeAccounts(dir).length, 4);
  const bound1 = Object.values(readAccountProxies(dir).accountProxies);
  assert.equal(new Set(bound1).size, 4, "every slot must bind a unique proxy node");

  // 2. Increase max slotCount to 30 while only 4 healthy nodes exist -> saves slotCount=30, keeps 4 unique accounts!
  const raise = await hooks.auth.methods[4].authorize({
    subId,
    operation: "edit",
    name: "",
    slotCount: "30",
    filter: "",
    rotateEveryMin: "",
  });
  assert.equal(raise.type, "success");
  assert.equal(readClashSubscriptions(dir)[0].slotCount, 30);
  assert.equal(readZenFreeAccounts(dir).length, 4, "must NOT create duplicate-node accounts beyond healthy count");
  assert.equal(new Set(Object.values(readAccountProxies(dir).accountProxies)).size, 4);

  // 3. Subscription drops from 4 -> 2 healthy nodes on refresh -> prunes #03 & #04 to preserve 1-to-1 uniqueness!
  activeNodes = [
    { name: "N1", port: p1 },
    { name: "N2", port: p2 },
  ];
  const refShrink = await hooks.auth.action(
    async () => readZenFreeAccounts(dir)[0].auth,
    {},
    { id: "refresh-clash" },
  );
  assert.match(refShrink.messages.zh, /已裁剪 2 个多余槽位/);
  assert.equal(readZenFreeAccounts(dir).length, 2, "excess slots must be pruned when healthy nodes drop");
  const boundAfterDrop = Object.values(readAccountProxies(dir).accountProxies);
  assert.equal(boundAfterDrop.length, 2);
  assert.equal(new Set(boundAfterDrop).size, 2, "never reuse one node across multiple slots");

  // 4. Subscription recovers to 4 healthy nodes on next refresh -> automatically expands back up to 4 (within slotCount=30)!
  activeNodes = [
    { name: "N1", port: p1 },
    { name: "N2", port: p2 },
    { name: "N3", port: p3 },
    { name: "N4", port: p4 },
  ];
  await hooks.auth.action(async () => readZenFreeAccounts(dir)[0].auth, {}, { id: "refresh-clash" });
  assert.equal(readZenFreeAccounts(dir).length, 4, "should automatically expand up to min(slotCount, healthyNodes)");
  const boundAfterRecover = Object.values(readAccountProxies(dir).accountProxies);
  assert.equal(boundAfterRecover.length, 4);
  assert.equal(new Set(boundAfterRecover).size, 4, "all 4 recovered slots must bind 4 unique proxy nodes");
});
test("import spreads slots over distinct egress IPs, records each slot exit IP, and shows it on the card", async (t) => {
  // Four nodes, two egress addresses: Zen meters the address, so only two
  // slots are worth creating.
  const yaml = [
    "proxies:",
    '  - { name: "A-01", type: http, server: 10.0.0.1, port: 8081 }',
    '  - { name: "A-02", type: http, server: 10.0.0.2, port: 8082 }',
    '  - { name: "A-03", type: http, server: 10.0.0.3, port: 8083 }',
    '  - { name: "A-04", type: http, server: 10.0.0.4, port: 8084 }',
  ].join("\n");
  const subServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/yaml" });
    res.end(yaml);
  });
  subServer.listen(0, "127.0.0.1");
  await once(subServer, "listening");
  t.after(() => {
    subServer.closeAllConnections();
    subServer.close();
  });

  const exitIpByPort = {
    8081: "203.0.113.7",
    8082: "203.0.113.7",
    8083: "198.51.100.4",
    8084: "198.51.100.4",
  };
  const dir = makeMagpieDir(t);
  const host = makeFakeHost(dir);

  const imported = await importOrUpdateClashSubscription({
    magpieDir: dir,
    url: `http://127.0.0.1:${subServer.address().port}/sub.yaml`,
    name: "Egress",
    slotCount: 4,
    client: host.input.client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
    probeNode: async (_ref) => ({ ok: true, latencyMs: 100 }),
    exitIpProbe: async (ref) => ({ ok: true, ip: exitIpByPort[new URL(ref).port], latencyMs: 30 }),
  });

  assert.equal(imported.ok, true);
  assert.equal(imported.healthyCount, 4, "every node still reports healthy");
  assert.equal(imported.distinctCount, 2, "two egress addresses out of four nodes");
  assert.equal(imported.activeSlots, 2, "one slot per egress address, not per node");
  assert.deepEqual(
    imported.subscription.slots.map((slot) => slot.exitIp).sort(),
    ["198.51.100.4", "203.0.113.7"],
  );

  const auth = host.readAuth()[imported.subscription.slots[0].slotKey];
  assert.ok(auth.metadata.clashExitIp, "the slot auth records the egress address");
  const usage = describeClashSubscriptionUsage(dir, auth);
  assert.match(usage.plan, /出口 (?:198\.51\.100\.4|203\.0\.113\.7)/);

  // Rotation keeps the same invariant: never two slots on one address.
  const rotated = await rotateClashSubscriptions({
    magpieDir: dir,
    client: host.input.client,
    isMagpieHost: true,
    currentSlot: "opencode-zen-free",
  });
  assert.equal(rotated.ok, true);
  const slots = readClashSubscriptions(dir)[0].slots;
  assert.equal(slots.length, 2);
  assert.equal(new Set(slots.map((slot) => slot.exitIp)).size, 2, "rotated slots stay on distinct addresses");
});
