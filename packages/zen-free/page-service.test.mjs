import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { startZenPageService } from "./page-service.mjs";
import { appendSubscriptionLogs } from "./subscription-logs.mjs";

test("the dashboard serves recent subscription logs with search, filtering and bounded pagination", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-page-logs-"));
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  startZenPageService({ magpieDir: dir, options: { port } });
  const state = globalThis.__zenFreePageService;
  t.after(async () => {
    state.server.closeAllConnections();
    await new Promise((resolve) => state.server.close(resolve));
    state.server = null;
    state.started = false;
    state.port = 0;
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("zen-free-page-logs-"));
    rmSync(dir, { recursive: true, force: true });
  });
  await once(state.server, "listening");
  const now = Date.now();
  await appendSubscriptionLogs(dir, Array.from({ length: 13 }, (_, i) => ({
    at: now - i * 1000,
    action: i % 3 === 0 ? "refresh" : "rotate",
    status: i % 3 === 0 ? "error" : "success",
    subscriptionId: i % 2 === 0 ? "s1" : "s2",
    subscriptionName: i % 2 === 0 ? "订阅 A" : "订阅 B",
    message: i % 3 === 0 ? "HTTP 503" : "",
    changes: i % 3 === 0 ? [] : [{ slotIndex: 1, fromNode: "JP-01", toNode: "US-01" }],
  })), { now });
  const base = `http://127.0.0.1:${port}`;
  const get = async (query = "") => {
    const response = await fetch(`${base}/api/subscription-logs${query}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  };

  let result = await get();
  assert.equal(result.total, 13);
  assert.equal(result.entries.length, 10);
  assert.equal(result.entries[0].at, now);
  assert.equal(result.retentionHours, 24);
  assert.equal(result.pages, 2);
  result = await get("?page=2");
  assert.equal(result.entries.length, 3);
  assert.equal(result.page, 2);
  result = await get("?page=99");
  assert.equal(result.page, 2);
  result = await get("?pageSize=1000&page=-5");
  assert.equal(result.pageSize, 100);
  assert.equal(result.page, 1);
  result = await get("?action=refresh&status=error");
  assert.equal(result.total, 5);
  assert.ok(result.entries.every((entry) => entry.action === "refresh" && entry.status === "error"));
  result = await get("?q=us-01");
  assert.equal(result.total, 8);
  result = await get("?q=HTTP%20503&subscriptionId=s1");
  assert.equal(result.total, 3);
  result = await get("?q=missing");
  assert.equal(result.total, 0);
  assert.equal(result.allTotal, 13);
  assert.equal(result.pages, 1);
  assert.deepEqual(result.entries, []);

  const dashboard = await fetch(`${base}/`);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /id="logsTitle"/);
  const script = await fetch(`${base}/zen-dashboard.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /api\/subscription-logs/);
});
