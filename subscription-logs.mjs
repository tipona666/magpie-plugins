// Rolling subscription maintenance history. Keep only public labels, counts
// and binding changes; subscription sources and proxy credentials stay out.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withFileLock } from "./magpie-proxies.mjs";

const FILE = "zen-free-subscription-logs.json";
export const SUBSCRIPTION_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
const ACTIONS = new Set(["poll", "refresh", "rotate", "retry"]);
const STATUSES = new Set(["success", "warning", "error", "skipped"]);
const COUNT_KEYS = ["checked", "refreshed", "rotated", "resumed", "retried", "failed", "skipped", "healthyCount", "distinctCount", "probedCount", "activeSlots", "pausedSlots", "paused", "removed"];

export function subscriptionLogsPath(magpieDir) {
  return join(magpieDir, FILE);
}

function sensitiveValues(subscriptions) {
  const values = new Set();
  for (const sub of subscriptions) {
    const sources = [sub?.url, ...(sub?.nodes || []).flatMap((node) => [node?.bindingProxyRef, node?.storedProxyRef]), ...(sub?.slots || []).map((slot) => slot?.storedProxyRef)];
    for (const source of sources) {
      if (!source) continue;
      values.add(String(source));
      try {
        const url = new URL(source);
        for (const value of [url.username, url.password, ...[...url.searchParams].filter(([key]) => /token|key|auth|secret|password|credential/i.test(key)).map(([, value]) => value)]) {
          if (!value) continue;
          values.add(value);
          try { values.add(decodeURIComponent(value)); } catch {}
        }
      } catch {}
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function safeText(value, secrets, max = 1000) {
  let text = String(value ?? "");
  for (const secret of secrets) text = text.split(secret).join("[redacted]");
  return text
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s\"'<>，；）)]+/gi, "[redacted]")
    .replace(/\b((?:proxy-)?authorization)\s*[:=]\s*(?:(?:basic|bearer)\s+)?[^\s,;]+/gi, "$1: [redacted]")
    .replace(/\b(password|passwd|pwd|token|api[_-]?key|secret)\s*[:=]\s*(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)/gi, "$1=[redacted]")
    .slice(0, max);
}

function publicEntry(entry, secrets = []) {
  if (!entry || !ACTIONS.has(entry.action) || !STATUSES.has(entry.status) || !Number.isFinite(entry.at)) return null;
  const counts = {};
  for (const key of COUNT_KEYS) {
    if (Number.isFinite(entry.counts?.[key])) counts[key] = Math.max(0, Math.trunc(entry.counts[key]));
  }
  return {
    id: String(entry.id || ""),
    at: entry.at,
    action: entry.action,
    trigger: entry.trigger === "auto" ? "auto" : "manual",
    status: entry.status,
    subscriptionId: safeText(entry.subscriptionId, secrets, 200),
    subscriptionName: safeText(entry.subscriptionName, secrets, 200),
    durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : 0,
    counts,
    message: safeText(entry.message, secrets),
    changes: (Array.isArray(entry.changes) ? entry.changes : []).filter((change) => change && typeof change === "object").slice(0, 50).map((change) => ({
      slotIndex: Math.max(0, Math.trunc(Number(change.slotIndex) || 0)),
      accountName: safeText(change.accountName, secrets, 200),
      fromNode: safeText(change.fromNode, secrets, 200),
      toNode: safeText(change.toNode, secrets, 200),
      fromExitIp: safeText(change.fromExitIp, secrets, 100),
      toExitIp: safeText(change.toExitIp, secrets, 100),
      fromStatus: ["active", "paused"].includes(change.fromStatus) ? change.fromStatus : "",
      toStatus: ["active", "paused"].includes(change.toStatus) ? change.toStatus : "",
    })),
  };
}

function loadEntries(filePath) {
  try {
    const data = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(data?.entries) ? data.entries : [];
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return [];
    throw error;
  }
}

function recentEntries(entries, now) {
  return entries.map((entry) => publicEntry(entry)).filter((entry) => entry && entry.at >= now - SUBSCRIPTION_LOG_RETENTION_MS && entry.at <= now);
}

function writeEntries(filePath, entries) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries })}\n`, { mode: 0o600 });
    renameSync(tmp, filePath);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

// Logging is best effort: a disk error must not turn a completed rotation or
// refresh into a failure. The lock also covers reads that prune expired rows.
export async function appendSubscriptionLogs(magpieDir, entries, { now = Date.now(), subscriptions = [] } = {}) {
  if (!magpieDir || !entries.length) return false;
  try {
    const secrets = sensitiveValues(subscriptions);
    const added = entries.map((entry) => publicEntry({ ...entry, id: randomUUID(), at: entry.at ?? now }, secrets)).filter(Boolean);
    const filePath = subscriptionLogsPath(magpieDir);
    await withFileLock(`${filePath}.lock`, () => {
      const retained = recentEntries([...loadEntries(filePath), ...added], now);
      writeEntries(filePath, retained);
    });
    return true;
  } catch {
    return false;
  }
}

export async function readSubscriptionLogs(magpieDir, { now = Date.now() } = {}) {
  if (!magpieDir) return [];
  const filePath = subscriptionLogsPath(magpieDir);
  return withFileLock(`${filePath}.lock`, () => {
    const stored = loadEntries(filePath);
    const retained = recentEntries(stored, now);
    if (retained.length !== stored.length) writeEntries(filePath, retained);
    return retained.reverse().sort((a, b) => b.at - a.at);
  });
}

export async function pruneSubscriptionLogs(magpieDir, options) {
  await readSubscriptionLogs(magpieDir, options);
}
