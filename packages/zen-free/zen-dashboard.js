// The dashboard served by the plugin's own loopback service. Unlike Magpie's
// plugin-page frame, this document may call the service's JSON API directly.
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const q = new URLSearchParams(location.search);
  const zh = ["zh", "zh-TW"].includes(q.get("lang"));
  const say = (en, cn) => zh ? cn : en;
  try {
    const t = JSON.parse(q.get("theme") || "{}");
    const root = document.documentElement.style;
    if (t.dark) root.setProperty("color-scheme", "dark");
    for (const [from, to] of [["fg", "--fg"], ["fg-2", "--fg2"], ["muted", "--muted"], ["faint", "--faint"], ["line", "--line"], ["accent", "--accent"], ["font", "--font"]]) {
      if (t[from]) root.setProperty(to, String(t[from]));
    }
  } catch {}
  const PAGE_SIZE = 10;
  let timer = 0;
  let accountRows = [];
  let filteredRows = [];
  let page = 1;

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
      const when = `${pad(h)}:00–${pad(h)}:59 · ${fmt(v)} tokens`;
      col.title = when;
      col.onclick = () => { $("chartTip").textContent = when; };
      col.append(bar, val);
      return col;
    }));
    $("chart").setAttribute("aria-label", say("Tokens used per hour today", "今日每小时使用的 Token"));
    $("axis").replaceChildren(...[0, 6, 12, 18, 23].map((h) => {
      const s = document.createElement("span");
      s.textContent = `${pad(h)}:00`;
      return s;
    }));
    $("day").textContent = d.day || "";
    $("total").textContent = fmt(d.total ?? hours.reduce((a, b) => a + b, 0));
    $("unit").textContent = say("tokens today", "今日 Token");
    if (!$("chartTip").textContent) $("chartTip").textContent = say("Tap a bar for that hour's tokens", "点按柱子查看该小时 Token");
  }

  function renderAccountPage() {
    const start = (page - 1) * PAGE_SIZE;
    const shown = filteredRows.slice(start, start + PAGE_SIZE);
    $("accounts").replaceChildren(...shown.map((a) => {
      const tr = document.createElement("tr");
      const name = document.createElement("td");
      name.textContent = a.name || a.slotKey || "";
      name.title = name.textContent;
      const proxy = document.createElement("td");
      proxy.className = "dim";
      proxy.textContent = a.proxy || "—";
      proxy.title = proxy.textContent;
      const exit = document.createElement("td");
      exit.className = "dim";
      exit.textContent = a.exitIp || "—";
      exit.title = exit.textContent;
      const mid = document.createElement("td");
      mid.className = "num";
      mid.textContent = fmt(a.today);
      const status = document.createElement("td");
      status.className = `status acct-status ${a.status || ""}`;
      status.textContent = a.detail || "";
      status.title = status.textContent;
      const act = document.createElement("td");
      act.className = "act";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "acct-refresh";
      btn.textContent = "↻";
      btn.title = say("Refresh this account", "刷新此账号");
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api(`api/refresh?user=${encodeURIComponent(a.user || a.name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          if (r.error) throw new Error(r.error);
          await Promise.all([refreshAccounts(), refresh()]);
        } catch (error) {
          $("status").textContent = error.message;
        } finally {
          btn.disabled = false;
        }
      };
      act.append(btn);
      tr.append(name, proxy, exit, mid, status, act);
      return tr;
    }));
    const pages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
    page = Math.min(page, pages);
    const numbers = [];
    for (let i = 1; i <= pages; i++) {
      if (pages <= 7 || i === 1 || i === pages || Math.abs(i - page) <= 1) numbers.push(i);
      else if (numbers.at(-1) !== "…") numbers.push("…");
    }
    $("pageNumbers").replaceChildren(...numbers.map((n) => {
      if (n === "…") {
        const s = document.createElement("span");
        s.className = "page-ellipsis";
        s.textContent = "…";
        return s;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = String(n);
      b.className = n === page ? "active" : "";
      b.setAttribute("aria-label", say(`Page ${n}`, `第 ${n} 页`));
      b.onclick = () => { page = n; renderAccountPage(); };
      return b;
    }));
    $("pageInfo").textContent = say(`Page ${page} of ${pages}`, `第 ${page} / ${pages} 页`);
    $("prevPage").disabled = page <= 1;
    $("nextPage").disabled = page >= pages;
    $("acctFound").textContent = filteredRows.length === accountRows.length
      ? say(`${accountRows.length} accounts`, `${accountRows.length} 个账号`)
      : say(`${filteredRows.length} of ${accountRows.length}`, `${filteredRows.length} / ${accountRows.length}`);
  }

  function filterAccounts() {
    const term = String($("acctSearch").value || "").trim().toLowerCase();
    filteredRows = term
      ? accountRows.filter((a) => [a.name, a.user, a.proxy, a.exitIp, a.detail, a.status].some((v) => String(v || "").toLowerCase().includes(term)))
      : accountRows.slice();
    page = 1;
    renderAccountPage();
  }

  function drawAccounts(d = {}) {
    accountRows = Array.isArray(d.accounts) ? d.accounts.slice() : [];
    $("accountCounts").textContent = zh
      ? `账号 ${d.total ?? accountRows.length} · 限流 ${d.cooling ?? 0} · 暂停 ${d.paused ?? 0} · 可用 ${d.available ?? 0}`
      : `${d.total ?? accountRows.length} accounts · ${d.cooling ?? 0} limited · ${d.paused ?? 0} paused · ${d.available ?? 0} available`;
    filterAccounts();
  }

  async function refreshAccounts() {
    try {
      drawAccounts(await api(`api/accounts?lang=${zh ? "zh" : "en"}`));
    } catch (error) {
      $("status").textContent = say("Couldn't read accounts", "读取账号失败") + `: ${error.message}`;
    }
  }

  function words() {
    $("title").textContent = say("Zen Usage Board", "Zen 用量面板");
    $("accountsTitle").textContent = say("Channel accounts", "渠道账号");
    $("thAccount").textContent = say("Account", "账号");
    $("thProxy").textContent = say("Proxy", "代理");
    $("thExit").textContent = say("Exit address", "出口地址");
    $("thToday").textContent = say("Today", "今日");
    $("thStatus").textContent = say("Status", "状态");
    $("acctSearch").placeholder = say("Search account / proxy / status…", "搜索账号 / 代理 / 状态…");
    $("sub").textContent = say("OpenCode Zen Free · today's tokens by local hour", "OpenCode Zen Free · 今日 Token 按本地小时统计");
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
      const report = await api(`api/doctor?lang=${zh ? "zh" : "en"}`);
      $("report").textContent = report || "";
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  words();
  $("acctSearch").oninput = filterAccounts;
  $("prevPage").onclick = () => { if (page > 1) { page--; renderAccountPage(); } };
  $("nextPage").onclick = () => { if (page * PAGE_SIZE < filteredRows.length) { page++; renderAccountPage(); } };
  $("sync").onclick = sync;
  $("doctor").onclick = doctor;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (timer) { clearInterval(timer); timer = 0; } }
    else { refresh(); refreshAccounts(); if (!timer) timer = setInterval(() => { refresh(); refreshAccounts(); }, 5000); }
  });
  refresh();
  refreshAccounts();
  timer = setInterval(() => { refresh(); refreshAccounts(); }, 5000);
  if (q.get("action") === "sync") sync();
  else if (q.get("action") === "doctor") doctor();
})();
