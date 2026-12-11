import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DIRECT_PROXY = "direct";
export const FOLLOW_PROXY = "follow";
export const CUSTOM_PROXY = "custom";
export const PROXY_REF_PREFIX = "@";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const AUTH_LOCK_STALE_MS = 10_000;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  try {
    const parsed = JSON.parse(stripBom(text));
    return isObjectRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readJsonFileForRead(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, data: undefined, fromBackup: false };
    return { exists: true, data: undefined, fromBackup: false, error };
  }
  const parsed = parseJsonObject(raw);
  if (parsed) return { exists: true, data: parsed, fromBackup: false };
  try {
    const bakRaw = readFileSync(`${filePath}.bak`, "utf8");
    const bakParsed = parseJsonObject(bakRaw);
    if (bakParsed) return { exists: true, data: bakParsed, fromBackup: true };
  } catch {}
  return { exists: true, data: undefined, fromBackup: false, error: new Error(`Invalid JSON in ${filePath}`) };
}

function writeDurableBytes(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      for (let off = 0; off < data.length; ) {
        off += writeSync(fd, data, off, data.length - off);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function writeJsonDurableWithBackup(filePath, object) {
  if (existsSync(filePath)) {
    const currentRaw = readFileSync(filePath);
    if (!parseJsonObject(currentRaw.toString("utf8"))) {
      throw new Error(`${filePath} cannot be parsed as JSON; refusing to overwrite`);
    }
    const bakPath = `${filePath}.bak`;
    let oldBak = null;
    try {
      oldBak = readFileSync(bakPath);
    } catch {}
    if (!oldBak || !oldBak.equals(currentRaw)) {
      writeDurableBytes(bakPath, currentRaw);
    }
  }
  const nextBytes = Buffer.from(`${JSON.stringify(object, null, 2)}\n`, "utf8");
  writeDurableBytes(filePath, nextBytes);
}

async function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const start = Date.now();
  let tries = 0;
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(error?.code)) throw error;
    }
    let stale = false;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs > AUTH_LOCK_STALE_MS;
    } catch {}
    if (stale || Date.now() - start > 2 * AUTH_LOCK_STALE_MS) {
      try {
        unlinkSync(lockPath);
      } catch {}
    }
    await sleep(Math.min(50, 5 + 5 * tries++));
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

export function resolveMagpieDir(input, options = {}) {
  if (typeof options?.magpieConfigDir === "string" && options.magpieConfigDir.trim()) {
    return options.magpieConfigDir.trim();
  }
  if (input?.magpie && typeof input?.directory === "string" && input.directory.trim()) {
    return input.directory.trim();
  }
  const candidates = [
    process.env.MAGPIE_CONFIG_DIR,
    typeof input?.directory === "string" ? input.directory : "",
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "",
    join(homedir(), ".config", "magpie"),
  ]
    .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
    .filter(Boolean);
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "settings.json")) ||
      existsSync(join(dir, "plugin-auth.json")) ||
      existsSync(join(dir, "providers.json"))
    ) {
      return dir;
    }
  }
  return undefined;
}

export function withProxyScheme(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return value.includes("://") ? value : `http://${value}`;
}

export function sanitizeProxyUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value === DIRECT_PROXY || value.startsWith(PROXY_REF_PREFIX)) return value;
  try {
    const parsed = new URL(withProxyScheme(value));
    parsed.username = "";
    parsed.password = "";
    const formatted = parsed.href;
    return parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? formatted.replace(/\/$/, "")
      : formatted;
  } catch {
    return value.replace(/\/\/[^/@\s]+@/, "//");
  }
}

export function validateProxyAddress(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "请输入代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  if (value === DIRECT_PROXY || value.startsWith(PROXY_REF_PREFIX)) {
    return "请填写完整的代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  }
  try {
    const parsed = new URL(withProxyScheme(value));
    if (!parsed.host || !ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return "代理地址格式无效，仅支持 http://、https://、socks5://、socks5h://";
    }
    return undefined;
  } catch {
    return "代理地址格式无效，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  }
}

export function normalizeCustomProxyUrl(raw) {
  const error = validateProxyAddress(raw);
  if (error) throw new Error(error);
  return withProxyScheme(String(raw ?? "").trim());
}

export function readMagpieProxies(magpieDir) {
  if (!magpieDir) return { proxies: [], proxyNames: {}, globalProxy: "" };
  const { data } = readJsonFileForRead(join(magpieDir, "settings.json"));
  if (!data) return { proxies: [], proxyNames: {}, globalProxy: "" };
  const rawList = Array.isArray(data.proxies) ? data.proxies : [];
  const seen = new Set();
  const proxies = [];
  for (const item of rawList) {
    if (!isObjectRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const members = Array.isArray(item.members)
      ? item.members.filter((member) => typeof member === "string" && member.trim())
      : [];
    const isGroup = members.length > 0;
    const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
    proxies.push({
      id,
      ref: `${PROXY_REF_PREFIX}${id}`,
      name,
      url: sanitizeProxyUrl(rawUrl),
      isGroup,
      memberCount: members.length,
      mode: typeof item.mode === "string" ? item.mode.trim() : "",
      isSSH: !isGroup && /^ssh:\/\//i.test(rawUrl),
    });
  }
  const proxyNames = {};
  if (isObjectRecord(data.proxyNames)) {
    for (const [id, name] of Object.entries(data.proxyNames)) {
      if (typeof name === "string" && name.trim()) proxyNames[id] = name.trim();
    }
  }
  const globalProxy = typeof data.proxy === "string" ? data.proxy.trim() : "";
  return { proxies, proxyNames, globalProxy };
}

function hasCustomEndpoint(providerEntry) {
  if (!isObjectRecord(providerEntry)) return false;
  return Boolean(
    providerEntry.chat ||
      providerEntry.responses ||
      providerEntry.anthropic ||
      providerEntry.gemini ||
      providerEntry.baseAPI,
  );
}

export function resolveMagpieProviderId(providersData, pluginProviderId = "opencode-zen-free") {
  const list = Array.isArray(providersData?.providers) ? providersData.providers : [];
  const collision = list.find(
    (item) => item?.id === pluginProviderId && hasCustomEndpoint(item),
  );
  return collision ? `${pluginProviderId}-plugin` : pluginProviderId;
}

export function readAccountProxies(magpieDir, pluginProviderId = "opencode-zen-free") {
  if (!magpieDir) return { magpieProviderId: pluginProviderId, providerProxy: "", accountProxies: {} };
  const { data } = readJsonFileForRead(join(magpieDir, "providers.json"));
  const magpieProviderId = resolveMagpieProviderId(data, pluginProviderId);
  const list = Array.isArray(data?.providers) ? data.providers : [];
  const entry = list.find((item) => item?.id === magpieProviderId);
  const accountProxies = {};
  if (isObjectRecord(entry?.accountProxies)) {
    for (const [user, value] of Object.entries(entry.accountProxies)) {
      const key = String(user).trim().toLowerCase();
      const proxy = typeof value === "string" ? value.trim() : "";
      if (key && proxy) accountProxies[key] = proxy;
    }
  }
  const providerProxy = typeof entry?.proxy === "string" ? entry.proxy.trim() : "";
  return { magpieProviderId, providerProxy, accountProxies };
}

export function bindAccountProxies(magpieDir, bindings, pluginProviderId = "opencode-zen-free") {
  if (!magpieDir || !Array.isArray(bindings) || bindings.length === 0) return false;
  const providersPath = join(magpieDir, "providers.json");
  let doc;
  if (existsSync(providersPath)) {
    const parsed = parseJsonObject(readFileSync(providersPath, "utf8"));
    if (!parsed) {
      throw new Error(`${providersPath} cannot be parsed as JSON; refusing to overwrite`);
    }
    doc = parsed;
  } else {
    doc = { providers: [] };
  }
  if (!Array.isArray(doc.providers)) doc.providers = [];
  const magpieProviderId = resolveMagpieProviderId(doc, pluginProviderId);
  let entry = doc.providers.find((item) => item?.id === magpieProviderId);
  if (!entry) {
    entry = { id: magpieProviderId };
    doc.providers.push(entry);
  }
  const nextProxies = {};
  if (isObjectRecord(entry.accountProxies)) {
    for (const [user, value] of Object.entries(entry.accountProxies)) {
      const key = String(user).trim().toLowerCase();
      const proxy = typeof value === "string" ? value.trim() : "";
      if (key && proxy) nextProxies[key] = proxy;
    }
  }
  for (const binding of bindings) {
    const key = String(binding?.accountName ?? "").trim().toLowerCase();
    if (!key) continue;
    const raw = typeof binding?.proxyRef === "string" ? binding.proxyRef.trim() : "";
    if (!raw || raw === FOLLOW_PROXY) {
      delete nextProxies[key];
    } else {
      nextProxies[key] = raw;
    }
  }
  if (Object.keys(nextProxies).length > 0) {
    entry.accountProxies = nextProxies;
  } else {
    delete entry.accountProxies;
  }
  writeJsonDurableWithBackup(providersPath, doc);
  return true;
}

export function authAccountName(auth) {
  if (!isObjectRecord(auth)) return "";
  for (const candidate of [auth.accountId, auth.metadata?.email, auth.metadata?.name, auth.email]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

export function authAccountScope(auth) {
  if (!isObjectRecord(auth)) return "";
  const proxyId = typeof auth.metadata?.proxyId === "string" ? auth.metadata.proxyId.trim() : "";
  const name = authAccountName(auth).toLowerCase();
  if (proxyId && name) return `${proxyId}:${name}`;
  return proxyId || name;
}

export function sanitizeAccountLabel(raw) {
  return String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function readZenFreeAccounts(magpieDir, pluginProviderId = "opencode-zen-free") {
  if (!magpieDir) return [];
  const { data } = readJsonFileForRead(join(magpieDir, "plugin-auth.json"));
  if (!data) return [];
  const { accountProxies } = readAccountProxies(magpieDir, pluginProviderId);
  const keys = Object.keys(data)
    .filter((key) => key === pluginProviderId || key.startsWith(`${pluginProviderId}#`))
    .sort((a, b) => (a === pluginProviderId ? -1 : b === pluginProviderId ? 1 : a.localeCompare(b)));
  return keys.map((slotKey) => {
    const auth = isObjectRecord(data[slotKey]) ? data[slotKey] : {};
    const accountName = authAccountName(auth);
    const lowerName = accountName.toLowerCase();
    const proxyId = typeof auth.metadata?.proxyId === "string" ? auth.metadata.proxyId.trim() : "";
    const metaProxyRef =
      typeof auth.metadata?.proxyRef === "string" ? auth.metadata.proxyRef.trim() : "";
    const liveProxyRef = lowerName ? accountProxies[lowerName] ?? "" : "";
    return {
      slotKey,
      auth,
      accountName,
      lowerName,
      proxyId,
      proxyRef: liveProxyRef || metaProxyRef,
      liveProxyRef,
      metaProxyRef,
    };
  });
}

export function allocateAccountName(preferred, usedLowerNames, suffixHint = "") {
  const base = sanitizeAccountLabel(preferred) || "Zen Account";
  if (!usedLowerNames.has(base.toLowerCase())) {
    usedLowerNames.add(base.toLowerCase());
    return base;
  }
  const cleanHint = sanitizeAccountLabel(suffixHint);
  if (cleanHint) {
    const hinted = sanitizeAccountLabel(`${base} (${cleanHint})`);
    if (hinted && !usedLowerNames.has(hinted.toLowerCase())) {
      usedLowerNames.add(hinted.toLowerCase());
      return hinted;
    }
  }
  for (let i = 2; ; i++) {
    const candidate = `${base} #${i}`;
    if (!usedLowerNames.has(candidate.toLowerCase())) {
      usedLowerNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

export function allocateSlotKey(pluginProviderId, usedSlots, reservedSlot = "", hint = "") {
  const normalizedHint = String(hint ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 12);
  if (normalizedHint) {
    const direct = `${pluginProviderId}#${normalizedHint}`;
    if (!usedSlots.has(direct) && direct !== reservedSlot) {
      usedSlots.add(direct);
      return direct;
    }
  }
  for (;;) {
    const suffix = randomBytes(4).toString("hex").slice(0, 6);
    const candidate = `${pluginProviderId}#${suffix}`;
    if (!usedSlots.has(candidate) && candidate !== reservedSlot) {
      usedSlots.add(candidate);
      return candidate;
    }
  }
}

export function buildAccountAuth({
  accountName,
  proxyId = "",
  proxyRef = "",
  proxyName = "",
  source = "manual",
}) {
  const metadata = {
    email: accountName,
    name: accountName,
    source,
  };
  if (proxyId) metadata.proxyId = proxyId;
  if (proxyRef) metadata.proxyRef = proxyRef;
  if (proxyName) metadata.proxyName = proxyName;
  return {
    type: "api",
    key: "public",
    metadata,
  };
}

export function sameZenFreeAccount(now, was) {
  if (!isObjectRecord(now) || !isObjectRecord(was)) return undefined;
  const nowProxyId = typeof now.metadata?.proxyId === "string" ? now.metadata.proxyId.trim() : "";
  const wasProxyId = typeof was.metadata?.proxyId === "string" ? was.metadata.proxyId.trim() : "";
  if (
    now.metadata?.source === "magpie-proxy-batch" &&
    nowProxyId &&
    wasProxyId &&
    nowProxyId === wasProxyId
  ) {
    return true;
  }
  const nowName = authAccountName(now).toLowerCase();
  const wasName = authAccountName(was).toLowerCase();
  if (nowName && wasName) return nowName === wasName;
  if (nowName || wasName) return false;
  return undefined;
}

export function describeAccountProxy(magpieDir, auth, pluginProviderId = "opencode-zen-free") {
  const accountName = authAccountName(auth);
  const lowerName = accountName.toLowerCase();
  const { accountProxies, providerProxy } = readAccountProxies(magpieDir, pluginProviderId);
  const { proxies, proxyNames } = readMagpieProxies(magpieDir);
  const choice =
    (lowerName && accountProxies[lowerName]) ||
    (typeof auth?.metadata?.proxyRef === "string" ? auth.metadata.proxyRef.trim() : "") ||
    providerProxy;
  if (!choice || choice === FOLLOW_PROXY) return "";
  if (choice === DIRECT_PROXY) return "直连";
  if (choice.startsWith(PROXY_REF_PREFIX)) {
    const id = choice.slice(PROXY_REF_PREFIX.length);
    const saved = proxies.find((item) => item.id === id);
    if (saved) return saved.name;
    if (proxyNames[id]) return `${proxyNames[id]} (已移除)`;
    if (typeof auth?.metadata?.proxyName === "string" && auth.metadata.proxyName.trim()) {
      return `${auth.metadata.proxyName.trim()} (已移除)`;
    }
    return choice;
  }
  return sanitizeProxyUrl(choice);
}

export function selectBatchTargets(proxies, scope = "all") {
  const nodes = proxies.filter((item) => !item.isGroup);
  const includeDirect =
    scope === "with_direct" || scope === "all_with_direct" || scope === "nodes_with_direct";
  const includeGroups = scope === "all" || scope === "all_with_direct" || nodes.length === 0;
  const chosen = includeGroups ? proxies : nodes;
  const targets = chosen.map((proxy) => ({
    kind: "saved",
    proxyId: proxy.id,
    proxyRef: proxy.ref,
    proxyName: proxy.name,
    url: proxy.url,
  }));
  if (includeDirect) {
    targets.push({
      kind: "direct",
      proxyId: DIRECT_PROXY,
      proxyRef: DIRECT_PROXY,
      proxyName: "Direct",
      url: "",
    });
  }
  return targets;
}

async function writeExtraAccountsDirect(magpieDir, entries) {
  if (!magpieDir || entries.length === 0) return;
  const authPath = join(magpieDir, "plugin-auth.json");
  await withFileLock(`${authPath}.lock`, async () => {
    let all = {};
    if (existsSync(authPath)) {
      const parsed = parseJsonObject(readFileSync(authPath, "utf8"));
      if (!parsed) {
        throw new Error(`${authPath} cannot be parsed as JSON; refusing to overwrite`);
      }
      all = parsed;
    }
    let changed = false;
    for (const { slotKey, auth } of entries) {
      if (JSON.stringify(all[slotKey]) !== JSON.stringify(auth)) {
        all[slotKey] = auth;
        changed = true;
      }
    }
    if (changed) writeJsonDurableWithBackup(authPath, all);
  });
}

async function persistExtraAccounts({ magpieDir, client, isMagpieHost, pluginProviderId, currentSlot, entries }) {
  if (entries.length === 0) return;
  const viaClient = [];
  const viaDisk = [];
  for (const entry of entries) {
    // In Magpie's host.js, client.auth.set({ path: { id: slotKey } }) remaps
    // id === pluginProviderId to scope.key (currentSlot), whereas any
    // `${pluginProviderId}#...` slotKey writes directly under host.js's lock
    // and emits the live `auth` event to Magpie.
    const canUseClient =
      isMagpieHost &&
      typeof client?.auth?.set === "function" &&
      (entry.slotKey !== pluginProviderId || entry.slotKey === currentSlot);
    if (canUseClient) viaClient.push(entry);
    else viaDisk.push(entry);
  }
  for (const { slotKey, auth } of viaClient) {
    await client.auth.set({ path: { id: slotKey }, body: auth });
  }
  if (viaDisk.length > 0) {
    await writeExtraAccountsDirect(magpieDir, viaDisk);
  }
}

export async function syncProxyAccounts({
  magpieDir,
  client,
  isMagpieHost = false,
  currentSlot = "",
  scope = "all",
  returnPrimary = false,
  pluginProviderId = "opencode-zen-free",
}) {
  if (!magpieDir) {
    return {
      ok: false,
      error: "未检测到 Magpie 配置目录，无法读取 Magpie 代理列表。",
    };
  }
  const { proxies } = readMagpieProxies(magpieDir);
  const targets = selectBatchTargets(proxies, scope);
  if (targets.length === 0) {
    return {
      ok: false,
      error:
        "Magpie 中尚未配置任何保存的 IP 代理。请先在「设置 → 代理」中添加代理，或改用「选择单个代理新增账号」。",
    };
  }
  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const existingBySlot = new Map(existing.map((item) => [item.slotKey, item]));
  const usedSlots = new Set(existing.map((item) => item.slotKey));
  const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));
  const matchedSlots = new Set();

  const plan = [];
  for (const target of targets) {
    // Prefer matching by live providers.json binding first so manual proxy
    // re-assignments made in Magpie's UI are respected instead of reverted.
    const match =
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          item.liveProxyRef &&
          item.liveProxyRef === target.proxyRef,
      ) ??
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          !item.liveProxyRef &&
          ((item.proxyId && item.proxyId === target.proxyId) ||
            (item.metaProxyRef && item.metaProxyRef === target.proxyRef)),
      );
    if (match) {
      matchedSlots.add(match.slotKey);
      const accountName =
        match.accountName || allocateAccountName(target.proxyName, usedLowerNames, target.proxyId);
      const auth = buildAccountAuth({
        accountName,
        proxyId: target.proxyId,
        proxyRef: target.proxyRef,
        proxyName: target.proxyName,
        source: "magpie-proxy-batch",
      });
      const authChanged = JSON.stringify(match.auth) !== JSON.stringify(auth);
      plan.push({
        status: "updated",
        authChanged,
        slotKey: match.slotKey,
        accountName,
        auth,
        proxyRef: target.proxyRef,
        proxyName: target.proxyName,
      });
      continue;
    }
    const accountName = allocateAccountName(target.proxyName, usedLowerNames, target.proxyId);
    const slotKey = allocateSlotKey(pluginProviderId, usedSlots, currentSlot, target.proxyId);
    const auth = buildAccountAuth({
      accountName,
      proxyId: target.proxyId,
      proxyRef: target.proxyRef,
      proxyName: target.proxyName,
      source: "magpie-proxy-batch",
    });
    plan.push({
      status: "added",
      authChanged: true,
      slotKey,
      accountName,
      auth,
      proxyRef: target.proxyRef,
      proxyName: target.proxyName,
    });
  }

  // Write providers.json first so every account's proxy binding is ready before
  // Magpie receives auth events and queries models/usage for the new accounts.
  bindAccountProxies(
    magpieDir,
    plan.map((item) => ({ accountName: item.accountName, proxyRef: item.proxyRef })),
    pluginProviderId,
  );

  let primary = null;
  if (returnPrimary) {
    // Prefer returning a newly added item so host.js saves it cleanly to
    // currentSlot; if all existed already, prefer one stored at the bare
    // provider slot (or the first item) so host.js's settle() merges cleanly.
    primary =
      plan.find((item) => item.status === "added") ??
      plan.find((item) => item.slotKey === pluginProviderId) ??
      plan[0];
  }

  const toPersist = plan.filter((item) => {
    if (primary && item === primary) return false;
    if (item.status === "added") return true;
    const prev = existingBySlot.get(item.slotKey)?.auth;
    return JSON.stringify(prev) !== JSON.stringify(item.auth);
  });

  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: toPersist,
  });

  const added = plan.filter((item) => item.status === "added").length;
  const updated = plan.length - added;
  return {
    ok: true,
    primary,
    added,
    updated,
    total: plan.length,
    accounts: plan.map((item) => ({
      accountName: item.accountName,
      proxyRef: item.proxyRef,
      proxyName: item.proxyName,
      status: item.status,
    })),
  };
}
