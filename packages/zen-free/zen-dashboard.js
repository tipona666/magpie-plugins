// The dashboard served by the plugin's own loopback service. Unlike Magpie's
// plugin-page frame, this document may call the service's JSON API directly.
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const q = new URLSearchParams(location.search);
  const zh = ["zh", "zh-TW"].includes(q.get("lang"));
  const say = (en, cn) => zh ? cn : en;
  let timer = 0;

  function fmt(n) {
    const v = Math.max(0, Number(n) || 0);
    if (!v) return "0M";
    const m = v / 1e6;
    if (m < 0.001) return "<0.001M";
    const d = m < 1 ? 3 : m < 10 ? 2 : m < 100 ? 1 : 0;
    const s = m.toFixed(d);
    return `${d ? s.replace(/\.?0+$/, "") : s}M`;
  }

  async function api(path, init = {}) {
    const r = await fetch(path, init);
    const type = r.headers.get("content-type") || "";
    const body = type.includes("json") ? await r.json() : await r.text();
    if (!r.ok) throw new Error(body?.error || body || `HTTP ${r.status}`);
    return body;
  }

  function draw(d = {}) {
    const hours = Array.isArray(d.hours) && d.hours.length === 24
      ? d.hours.map((x) => Math.max(0, Number(x) || 0))
      : new Array(24).fill(0);
    const peak = Math.max(1, ...hours);
    $("chart").replaceChildren(...hours.map((v, h) => {
      const col = document.createElement("div");
      col.className = "col";
      const bar = document.createElement("div");
      bar.className = "bar";
      bar.style.height = v ? `${Math.max(2, (100 * v) / peak)}%` : "0%";
      bar.style.display = v ? "" : "none";
      const val = document.createElement("div");
      val.className = "val";
      val.textContent = v ? fmt(v) : "";
      col.title = `${pad(h)}:00–${pad(h)}:59 · ${fmt(v)} tokens`;
      col.append(bar, val);
      return col;
    }));
    $("chart").setAttribute("aria-label", say("Tokens used per hour today", "今日每小时使用的 Token"));
    $("axis").replaceChildren(...[0, 4, 8, 12, 16, 20].map((h) => {
      const s = document.createElement("span");
      s.textContent = `${pad(h)}:00`;
      return s;
    }));
    $("day").textContent = d.day || "";
    $("total").textContent = fmt(d.total ?? hours.reduce((a, b) => a + b, 0));
    $("unit").textContent = say("tokens today", "今日 Token");
    $("accounts").textContent = d.accounts ? say(`· ${d.accounts} accounts`, `· ${d.accounts} 个账号`) : "";
  }

  function drawAccounts(d = {}) {
    const rows = Array.isArray(d.accounts) ? d.accounts : [];
    $("accountCounts").textContent = zh
      ? `账号 ${d.total ?? rows.length} · 限流 ${d.cooling ?? 0} · 暂停 ${d.paused ?? 0} · 可用 ${d.available ?? 0}`
      : `${d.total ?? rows.length} accounts · ${d.cooling ?? 0} limited · ${d.paused ?? 0} paused · ${d.available ?? 0} available`;
    $("accounts").replaceChildren(...rows.map((a) => {
      const row = document.createElement("div");
      row.className = "acct-row";
      const name = document.createElement("span");
      name.className = "acct-name";
      name.textContent = a.name || a.slotKey || "";
      name.title = name.textContent;
      const mid = document.createElement("span");
      mid.className = "acct-mid";
      mid.textContent = fmt(a.today);
      const status = document.createElement("span");
      status.className = `acct-status ${a.status || ""}`;
      status.textContent = a.detail || "";
      status.title = status.textContent;
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "acct-refresh";
      refresh.textContent = "↻";
      refresh.title = say("Refresh this account", "刷新此账号");
      refresh.onclick = async () => {
        refresh.disabled = true;
        try {
          const r = await api(`api/refresh?user=${encodeURIComponent(a.user || a.name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          if (r.error) throw new Error(r.error);
          await Promise.all([refreshAccounts(), refresh()]);
        } catch (error) {
          $("status").textContent = error.message;
        } finally {
          refresh.disabled = false;
        }
      };
      row.append(name, mid, status, refresh);
      return row;
    }));
  }

  async function refreshAccounts() {
    try {
      drawAccounts(await api(`api/accounts?lang=${zh ? "zh" : "en"}`));
    } catch (error) {
      $("status").textContent = say("Couldn't read accounts", "读取账号失败") + `: ${error.message}`;
    }
  }

  function words() {
    $("accountsTitle").textContent = say("Channel accounts", "渠道账号");
    $("sub").textContent = say("Today's tokens by local hour, with no guessed quota", "今日 Token 按本地小时统计，不估算总额度");
    $("chartTitle").textContent = say("Today's tokens", "今日 Token");
    $("note").textContent = say("From Magpie's usage.jsonl; only actual use counts.", "数据来自 Magpie 的 usage.jsonl；只统计实际用量。");
    $("sync").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("doctor").textContent = say("Health report", "体检报告");
  }

  async function refresh() {
    try {
      draw(await api("api/usage"));
    } catch (error) {
      $("status").textContent = say("Couldn't read usage", "读取用量失败") + `: ${error.message}`;
    }
  }

  async function sync() {
    const b = $("sync");
    b.disabled = true;
    $("status").textContent = say("Syncing…", "正在同步…");
    try {
      const r = await api("api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      $("status").textContent = r.message || r.error || "";
      await Promise.all([refresh(), refreshAccounts()]);
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  async function doctor() {
    const b = $("doctor");
    b.disabled = true;
    $("status").textContent = say("Reading local state…", "正在读取本地状态…");
    try {
      $("report").textContent = await api(`api/doctor?lang=${zh ? "zh" : "en"}`);
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  words();
  $("sync").onclick = sync;
  $("doctor").onclick = doctor;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (timer) { clearInterval(timer); timer = 0; } }
    else { refresh(); if (!timer) timer = setInterval(refresh, 5000); }
  });
  refresh();
  refreshAccounts();
  timer = setInterval(() => { refresh(); refreshAccounts(); }, 5000);
  if (q.get("action") === "sync") sync();
  else if (q.get("action") === "doctor") doctor();
})();
