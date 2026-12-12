// Magpie carries plugin-auth.json through its opt-in, encrypted sign-in
// backup. A keyless account can use its private key field for the portable
// subscription definition; display metadata keeps no subscription secrets.
import { deflateRawSync, inflateRawSync } from "node:zlib";

const PREFIX = "zen-clash-sync-v1:";
const MAX_BYTES = 8 << 20;

export function portableClashSource(nodes) {
  return JSON.stringify({ proxies: (nodes || []).filter((node) => node?.bindingProxyRef).map((node) => ({ name: node.name, url: node.bindingProxyRef })) });
}

export function clashSubscriptionSyncKey(sub) {
  const definition = {
    version: 1,
    id: sub.id,
    name: sub.name,
    url: sub.url,
    filter: String(sub.filter || ""),
    slotCount: Number(sub.slotCount) || 10,
    rotateEveryMin: Number(sub.rotateEveryMin) || 0,
    refreshEveryMin: Number(sub.refreshEveryMin) || 360,
    configUpdatedAt: Number(sub.configUpdatedAt) || 0,
    portableSource: /^https?:\/\//i.test(sub.url) ? "" : (sub.portableSource || portableClashSource(sub.nodes)),
  };
  const bytes = Buffer.from(JSON.stringify(definition), "utf8");
  if (bytes.length > MAX_BYTES) throw new Error("订阅同步配置超过 8 MB 限制");
  return PREFIX + deflateRawSync(bytes).toString("base64url");
}

export function readClashSubscriptionSyncKey(key) {
  if (typeof key !== "string" || !key.startsWith(PREFIX) || key.length > MAX_BYTES * 2) return null;
  try {
    const definition = JSON.parse(inflateRawSync(Buffer.from(key.slice(PREFIX.length), "base64url"), { maxOutputLength: MAX_BYTES }).toString("utf8"));
    if (definition?.version !== 1 || typeof definition.id !== "string" || !definition.id || typeof definition.url !== "string" || !definition.url || typeof definition.name !== "string") return null;
    for (const field of ["slotCount", "rotateEveryMin", "refreshEveryMin", "configUpdatedAt"]) {
      if (!Number.isFinite(definition[field]) || definition[field] < 0) return null;
    }
    if (definition.slotCount < 1 || definition.slotCount > 50 || definition.rotateEveryMin > 10080 || definition.refreshEveryMin > 10080) return null;
    if (typeof definition.filter !== "string" || typeof definition.portableSource !== "string") return null;
    const { version, ...sub } = definition;
    return sub;
  } catch {
    return null;
  }
}

export function mergeSyncedClashSubscriptions(stored, accounts, { authReadable = true } = {}) {
  const carried = new Map();
  for (const account of accounts) {
    const definition = readClashSubscriptionSyncKey(account.auth?.key);
    if (!definition || definition.id !== account.auth?.metadata?.clashSubId) continue;
    const previous = carried.get(definition.id);
    if (!previous || definition.configUpdatedAt > previous.configUpdatedAt) carried.set(definition.id, definition);
  }
  const saved = new Map(stored.map((sub) => [sub.id, sub]));
  const result = [];
  for (const id of new Set([...saved.keys(), ...carried.keys()])) {
    const local = saved.get(id);
    const remote = carried.get(id);
    const group = accounts.filter((account) => account.auth?.metadata?.clashSubId === id);
    if (!remote) {
      // A subscription removed through native sign-in sync stays removed.
      // Never infer a removal from an unreadable auth file or an import whose
      // primary account has not been saved by the host yet.
      if (local && !(local.syncReady && authReadable && group.length === 0)) result.push(local);
      continue;
    }
    if (local && ((Number(local.configUpdatedAt) || 0) >= remote.configUpdatedAt)) {
      result.push({ ...local, syncReady: true });
      continue;
    }
    const slots = group.map((account) => {
      const meta = account.auth?.metadata || {};
      return {
        index: Number(meta.clashSlotIndex) || 0,
        slotKey: account.slotKey,
        accountName: account.accountName,
        nodeName: String(meta.clashNodeName || meta.proxyName || ""),
        proxyId: account.proxyId,
        storedProxyRef: account.proxyRef,
        exitIp: "",
        latencyMs: 0,
        status: "active",
      };
    }).filter((slot) => slot.index > 0).sort((a, b) => a.index - b.index);
    result.push({
      ...remote,
      slots,
      nodes: [],
      userinfo: {},
      cursor: 0,
      lastRefreshedAt: 0,
      lastRotatedAt: 0,
      lastError: "",
      syncReady: true,
      syncNeedsRefresh: true,
    });
  }
  return result;
}
