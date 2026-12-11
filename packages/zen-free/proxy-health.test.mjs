// P1: egress IP per slot, and the 429 cooling record per slot.
//
// Zen's free tier meters the address a request leaves from, so two things
// have to survive a request: which address a slot leaves from (to spread slots
// over allowances), and when a slot was told its allowance is spent (to keep
// it out of rotation until the day rolls over).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ZenFreePlugin } from "./index.mjs";
import { dedupeNodesByExitIp } from "./clash-subscriptions.mjs";
import {
  accountHealth,
  cooldownText,
  cooldownTextZh,
  coolingScopes,
  forgetAccountHealth,
  healthFilePath,
  isCooling,
  limitResetAt,
  nextUtcMidnight,
  noteAccountLimit,
  noteAccountSuccess,
  parseExitIp,
  parseRetryAfter,
  probeExitIp,
  readHealth,
  summarizeHealth,
} from "./proxy-health.mjs";

const HEALTH_SCOPE = "@px:acct-1";

function makeMagpieDir(t, { pluginAuth } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(pluginAuth ?? {}, null, 2));
  return dir;
}

async function waitFor(check, timeoutMs = 2_000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("parseRetryAfter reads delta-seconds and HTTP dates, and rejects the rest", () => {
  const now = Date.UTC(2026, 1, 4, 10, 0, 0);
  assert.equal(parseRetryAfter("120", now), now + 120_000);
  assert.equal(parseRetryAfter(" Wed, 04 Feb 2026 11:00:00 GMT ", now), Date.UTC(2026, 1, 4, 11, 0, 0));
  assert.equal(parseRetryAfter("0", now), 0);
  assert.equal(parseRetryAfter("soon", now), 0);
  assert.equal(parseRetryAfter("Wed, 04 Feb 2025 11:00:00 GMT", now), 0, "a past date is not a reset");
  assert.equal(parseRetryAfter(undefined, now), 0);
});

test("limitResetAt uses Retry-After, else the free tier's 00:00 UTC reset, else nothing", () => {
  const now = Date.UTC(2026, 1, 4, 10, 30, 0);
  const headers = new Headers({ "retry-after": "60" });
  assert.equal(limitResetAt(429, headers, now), now + 60_000);
  assert.equal(limitResetAt(429, {}, now), nextUtcMidnight(now));
  assert.equal(limitResetAt(429, undefined, now), nextUtcMidnight(now));
  assert.equal(limitResetAt(200, headers, now), 0);
  assert.equal(limitResetAt(500, headers, now), 0);
  // Plain lower-case records are read like Headers.
  assert.equal(limitResetAt(429, { "Retry-After": "30" }, now), now + 30_000);
});

test("nextUtcMidnight always moves to the coming 00:00 UTC", () => {
  assert.equal(nextUtcMidnight(Date.UTC(2026, 1, 4, 23, 59, 59)), Date.UTC(2026, 1, 5));
  assert.equal(nextUtcMidnight(Date.UTC(2026, 1, 4, 0, 0, 0)), Date.UTC(2026, 1, 5));
  assert.equal(nextUtcMidnight(Date.UTC(2026, 11, 31, 12)), Date.UTC(2027, 0, 1));
});

test("parseExitIp reads cloudflare's trace, ipify's JSON and bare text, and refuses junk", () => {
  const trace = "fl=123abc\nh=cloudflare.com\nip=203.0.113.7\nts=1767000000.1\nvisit_scheme=http";
  assert.equal(parseExitIp(trace), "203.0.113.7");
  assert.equal(parseExitIp('{"ip":"198.51.100.9"}'), "198.51.100.9");
  assert.equal(parseExitIp("198.51.100.9\n"), "198.51.100.9");
  assert.equal(parseExitIp("2001:db8::1"), "2001:db8::1");
  assert.equal(parseExitIp("ip=not-an-ip"), "");
  assert.equal(parseExitIp(""), "");
  assert.equal(parseExitIp("<html>blocked</html>"), "");
});

test("probeExitIp asks through the proxy and reports the address it leaves from", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("fl=abc\nip=203.0.113.7\nts=1\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const res = await probeExitIp(`http://127.0.0.1:${server.address().port}`, {
    url: "http://upstream.invalid/cdn-cgi/trace",
    timeoutMs: 2_000,
  });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "203.0.113.7");
  assert.ok(res.latencyMs >= 1);
  assert.equal(seen[0], "GET http://upstream.invalid/cdn-cgi/trace", "absolute-form through an HTTP proxy");
});

test("probeExitIp answers a broken proxy and a hung one with an error, never a guess", async (t) => {
  const hanging = http.createServer(() => {});
  hanging.listen(0, "127.0.0.1");
  await once(hanging, "listening");
  t.after(() => {
    hanging.closeAllConnections();
    hanging.close();
  });

  const timedOut = await probeExitIp(`http://127.0.0.1:${hanging.address().port}`, {
    url: "http://upstream.invalid/cdn-cgi/trace",
    timeoutMs: 150,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.ip, "");
  assert.match(timedOut.error, /timeout/);

  const refused = await probeExitIp("http://127.0.0.1:1", {
    url: "http://upstream.invalid/cdn-cgi/trace",
    timeoutMs: 300,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ip, "");
});

test("dedupeNodesByExitIp keeps the fastest node per address and every node that could not say", () => {
  const nodes = [
    { name: "A", exitIp: "1.1.1.1", latencyMs: 80 },
    { name: "B", exitIp: "1.1.1.1", latencyMs: 40 },
    { name: "C", exitIp: "2.2.2.2", latencyMs: 90 },
    { name: "D", exitIp: "", latencyMs: 70 },
    { name: "E", latencyMs: 60 },
    { name: "F", exitIp: "2.2.2.2", latencyMs: 30 },
  ];
  const kept = dedupeNodesByExitIp([nodes[1], nodes[0], nodes[2], nodes[3], nodes[4], nodes[5]]);
  assert.deepEqual(
    kept.map((n) => n.name),
    ["B", "C", "D", "E"],
  );
  assert.deepEqual(dedupeNodesByExitIp(undefined), []);
});

test("a 429 is recorded per slot with its reset, cleared by a served request, and pruned on demand", async (t) => {
  const dir = makeMagpieDir(t);
  const now = Date.UTC(2026, 1, 4, 10, 0, 0);

  // Two concurrent 429s (the host sends them in parallel) both count.
  await Promise.all([
    noteAccountLimit(dir, { scope: HEALTH_SCOPE, accountName: "acct-1", subId: "s1", headers: {}, now }),
    noteAccountLimit(dir, {
      scope: HEALTH_SCOPE,
      accountName: "acct-1",
      subId: "s1",
      headers: { "retry-after": "600" },
      now,
    }),
  ]);

  const file = healthFilePath(dir);
  assert.ok(existsSync(file), "health file is written");
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600, "health file stays private");
  }

  const health = readHealth(dir);
  const entry = accountHealth(health, HEALTH_SCOPE);
  assert.equal(entry.limitHits, 2, "both limits counted under the pane's lock");
  assert.equal(entry.subId, "s1");
  assert.equal(entry.coolingUntil, Math.max(nextUtcMidnight(now), now + 600_000));
  assert.equal(isCooling(entry, now), true);
  assert.equal(isCooling(entry, nextUtcMidnight(now) + 1), false);
  assert.deepEqual(coolingScopes(health, now), [HEALTH_SCOPE]);
  assert.match(cooldownText(entry, now), /^429 cooldown until \d{2}:\d{2} UTC/);
  assert.match(cooldownTextZh(entry, now), /^429 冷却至 \d{2}:\d{2} UTC/);

  const summary = summarizeHealth(dir, now);
  assert.equal(summary.cooling, 1);
  assert.equal(summary.limited, 1);
  assert.equal(summary.accounts[0].limitHits, 2);

  // A served request ends the cooling early.
  await noteAccountSuccess(dir, { scope: HEALTH_SCOPE, now: now + 1_000 });
  assert.equal(isCooling(accountHealth(readHealth(dir), HEALTH_SCOPE), now + 1_000), false);
  assert.equal(cooldownText(accountHealth(readHealth(dir), HEALTH_SCOPE), now + 1_000), "");

  // A non-429 status never starts one.
  await noteAccountLimit(dir, { scope: "other", status: 200, now });
  assert.equal(accountHealth(readHealth(dir), "other"), undefined);

  assert.equal(await forgetAccountHealth(dir, [HEALTH_SCOPE]), 1);
  assert.equal(accountHealth(readHealth(dir), HEALTH_SCOPE), undefined);
  assert.equal(await forgetAccountHealth(dir, [HEALTH_SCOPE]), 0);
});

test("the plugin records Zen's 429 for the account and shows the cooldown on its card", async (t) => {
  const dir = makeMagpieDir(t);
  const auth = {
    type: "api",
    key: "public",
    accountId: "acct-1",
    metadata: { proxyId: "@px", clashSubId: "s1", clashNodeName: "US-01" },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "big-pickle" }] });
    if (url.endsWith("/chat/completions")) {
      return new Response(
        JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    }
    return Response.json({});
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const hooks = await ZenFreePlugin({ directory: dir, magpie: { cardActions: true } });
  const loader = await hooks.auth.loader(async () => auth);
  const response = await loader.fetch("https://opencode.ai/inference/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "big-pickle", stream: true, messages: [] }),
  });
  assert.equal(response.status, 429);
  await response.text();

  const entry = await waitFor(() => accountHealth(readHealth(dir), HEALTH_SCOPE));
  assert.ok(entry, "the 429 is written to zen-free-health.json for this slot");
  assert.equal(entry.limitHits, 1);
  assert.equal(entry.accountName, "acct-1");
  assert.equal(entry.subId, "s1");
  assert.equal(entry.coolingUntil, nextUtcMidnight(entry.lastLimitAt));

  const usage = await hooks.auth.usage(async () => auth);
  assert.match(usage.plan, /429 cooldown until \d{2}:\d{2} UTC/);
  assert.doesNotMatch(usage.plan, /FreeUsageLimitError|token/, "no credential or raw error leaks into the card");

  // The health file never carries the subscription URL or any secret.
  const raw = readFileSync(healthFilePath(dir), "utf8");
  assert.doesNotMatch(raw, /https?:\/\//);
});
