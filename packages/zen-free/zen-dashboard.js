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
  let chartPoints = [];
  let accountRows = [];
  let allAccountData = { accounts: [] };
  let proxyRows = [];
  let dim = "all";
  let tableMode = "node";
  let selectedKey = "";
  let currentUsage = null;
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

  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(name, attrs = {}) {
    const node = document.createElementNS(SVGNS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function smoothPath(points) {
    if (!points.length) return "";
    let d = `M ${points[0].x} ${points[0].y}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = Math.max(8, Math.min(172, p1.y + (p2.y - p0.y) / 6));
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = Math.max(8, Math.min(172, p2.y - (p3.y - p1.y) / 6));
      d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`;
    }
    return d;
  }

  function showChartPoint(index) {
    const p = chartPoints[index];
    if (!p) return;
    const when = `${pad(p.hour)}:00–${pad(p.hour)}:59 · ${fmt(p.value)} tokens`;
    $("chartTooltip").textContent = when;
    $("chartTooltip").style.left = `${Math.max(8, Math.min(92, (p.x / 1000) * 100))}%`;
    $("chartTooltip").style.top = `${(p.y / 180) * 100}%`;
    $("chartTooltip").classList.add("on");
    const guide = $("chartGuide");
    guide.setAttribute("x1", p.x);
    guide.setAttribute("x2", p.x);
    guide.classList.add("on");
    const dot = $("chartDot");
    dot.setAttribute("cx", p.x);
    dot.setAttribute("cy", p.y);
    dot.classList.add("on");
    $("chartTip").textContent = when;
  }

  function bindChartHover() {
    const svg = $("chart");
    svg.onpointermove = (event) => {
      if (!chartPoints.length) return;
      const box = svg.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      showChartPoint(Math.round(ratio * (chartPoints.length - 1)));
    };
    svg.onpointerleave = () => {
      $("chartTooltip").classList.remove("on");
      $("chartGuide").classList.remove("on");
      $("chartDot").classList.remove("on");
      $("chartTip").textContent = say("Hover the line for that hour's tokens", "鼠标悬浮曲线查看该小时 Token");
    };
  }

  function draw(d = {}) {
    const hours = Array.isArray(d.hours) && d.hours.length === 24
      ? d.hours.map((x) => Math.max(0, Number(x) || 0))
      : new Array(24).fill(0);
    const peak = Math.max(1, ...hours);
    chartPoints = hours.map((v, h) => ({ hour: h, value: v, x: (h / 23) * 1000, y: 172 - (v / peak) * 160 }));
    const path = smoothPath(chartPoints);
    const area = path ? `${path} L 1000 180 L 0 180 Z` : "";
    const svg = $("chart");
    const parts = [];
    for (const y of [12, 68, 124, 180]) {
      parts.push(svgEl("line", { x1: 0, x2: 1000, y1: y, y2: y, class: "chart-grid" }));
    }
    parts.push(svgEl("path", { d: area, class: "chart-area" }));
    parts.push(svgEl("path", { d: path, class: "chart-line" }));
    parts.push(svgEl("line", { id: "chartGuide", x1: 0, x2: 0, y1: 8, y2: 180, class: "chart-guide" }));
    parts.push(svgEl("circle", { id: "chartDot", cx: 0, cy: 0, r: 5, class: "chart-dot" }));
    svg.replaceChildren(...parts);
    svg.setAttribute("aria-label", say("Tokens used by hour today", "今日每小时 Token 趋势"));
    bindChartHover();
    $("axis").replaceChildren(...[0, 6, 12, 18, 23].map((h) => {
      const s = document.createElement("span");
      s.textContent = `${pad(h)}:00`;
      return s;
    }));
    $("day").textContent = d.day || "";
    $("total").textContent = fmt(d.total ?? hours.reduce((a, b) => a + b, 0));
    $("unit").textContent = say("tokens today", "今日 Token");
    if (!$("chartTip").textContent) $("chartTip").textContent = say("Hover the line for that hour's tokens", "鼠标悬浮曲线查看该小时 Token");
  }

  function renderAccountPage() {
    const start = (page - 1) * PAGE_SIZE;
    const shown = filteredRows.slice(start, start + PAGE_SIZE);
    const showAccounts = filteredRows.some((g) => g.users.length > 1);
    const table = $("accounts").closest("table");
    table.classList.toggle("no-accounts", !showAccounts);
    $("colAccounts").style.display = showAccounts ? "" : "none";
    $("thAccounts").style.display = showAccounts ? "" : "none";
    $("accounts").replaceChildren(...shown.map((a) => {
      const tr = document.createElement("tr");
      const primary = document.createElement("td");
      primary.className = "primary";
      primary.textContent = a.primary || "—";
      primary.title = primary.textContent;
      const secondary = document.createElement("td");
      secondary.className = "dim";
      secondary.textContent = a.secondary || "—";
      secondary.title = secondary.textContent;
      const mid = document.createElement("td");
      mid.className = "num";
      mid.textContent = fmt(a.today);
      const status = document.createElement("td");
      status.className = `status acct-status ${a.status || ""}`;
      status.textContent = a.detail || "";
      status.title = status.textContent;
      const accounts = document.createElement("td");
      accounts.className = "accounts";
      accounts.textContent = a.users.join("、") || `— (${a.count})`;
      accounts.title = accounts.textContent;
      const act = document.createElement("td");
      act.className = "act";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "acct-refresh";
      btn.textContent = "↻";
      btn.title = say("Refresh these accounts", "刷新该节点下的账号");
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          for (const user of a.users) {
            const r = await api(`api/refresh?user=${encodeURIComponent(user)}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
            if (r.error) throw new Error(r.error);
          }
          await Promise.all([refreshAccounts(), refresh()]);
        } catch (error) {
          $("status").textContent = error.message;
        } finally {
          btn.disabled = false;
        }
      };
      act.append(btn);
      tr.append(primary, secondary, mid, status, ...(showAccounts ? [accounts] : []), act);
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
    const totalGroups = groupAccountRows().length;
    $("acctFound").textContent = filteredRows.length === totalGroups
      ? say(`${totalGroups} groups`, `${totalGroups} 个分组`)
      : say(`${filteredRows.length} of ${totalGroups}`, `${filteredRows.length} / ${totalGroups}`);
  }

  function groupAccountRows() {
    const byExit = tableMode === "exit";
    const groups = new Map();
    for (const a of accountRows) {
      const primary = String((byExit ? a.exitIp : a.proxy) || (byExit ? "未知出口" : "未知节点"));
      const secondary = String((byExit ? a.proxy : a.exitIp) || "—");
      let g = groups.get(primary);
      if (!g) {
        g = { primary, secondary, today: 0, status: "available", detail: a.detail || "", users: [], count: 0 };
        groups.set(primary, g);
      }
      g.today += Number(a.today) || 0;
      g.count++;
      const name = a.user || a.name || "";
      if (name && !g.users.includes(name)) g.users.push(name);
      const rank = { available: 0, cooling: 1, paused: 2 };
      if ((rank[a.status] || 0) > (rank[g.status] || 0)) {
        g.status = a.status || "available";
        g.detail = a.detail || "";
      }
    }
    return [...groups.values()].sort((a, b) => b.today - a.today || a.primary.localeCompare(b.primary));
  }

  function filterAccounts() {
    const term = String($("acctSearch").value || "").trim().toLowerCase();
    const rows = groupAccountRows();
    filteredRows = term
      ? rows.filter((a) => [a.primary, a.secondary, a.users.join(" "), a.detail, a.status].some((v) => String(v || "").toLowerCase().includes(term)))
      : rows;
    page = 1;
    renderAccountPage();
  }

  function drawAccounts(d = {}) {
    accountRows = Array.isArray(d.accounts) ? d.accounts.slice() : [];
    const unitKey = tableMode === "exit" ? "exitIp" : "proxy";
    const units = new Set(accountRows.map((a) => a[unitKey]).filter(Boolean)).size;
    const unit = tableMode === "exit" ? (zh ? "出口" : "egress") : (zh ? "节点" : "nodes");
    $("accountCounts").textContent = zh
      ? `账号 ${d.total ?? accountRows.length} · ${unit} ${units} · 限流 ${d.cooling ?? 0} · 暂停 ${d.paused ?? 0} · 可用 ${d.available ?? 0}`
      : `${d.total ?? accountRows.length} accounts · ${units} ${unit} · ${d.cooling ?? 0} limited · ${d.paused ?? 0} paused · ${d.available ?? 0} available`;
    filterAccounts();
  }

  function applyAccountFilter() {
    let rows = Array.isArray(allAccountData.accounts) ? allAccountData.accounts.slice() : [];
    const names = dim === "all" ? null : new Set(currentUsage?.focus?.accountNames || []);
    if (names) rows = rows.filter((a) => names.has(a.user || a.name));
    drawAccounts({ ...allAccountData, accounts: rows });
  }

  async function refreshAccounts() {
    try {
      allAccountData = await api(`api/accounts?lang=${zh ? "zh" : "en"}`);
      applyAccountFilter();
    } catch (error) {
      $("status").textContent = say("Couldn't read accounts", "读取账号失败") + `: ${error.message}`;
    }
  }

  function renderGroupPick(d) {
    const pick = $("groupPick");
    pick.hidden = dim === "all";
    if (dim === "all") return;
    const groups = Array.isArray(d.groups) ? d.groups : [];
    if (!groups.some((g) => g.key === selectedKey)) selectedKey = groups[0]?.key || "";
    pick.replaceChildren(...groups.map((g) => {
      const opt = document.createElement("option");
      opt.value = g.key;
      opt.textContent = `${g.key} · ${fmt(g.total)}`;
      return opt;
    }));
    pick.value = selectedKey;
  }

  function words() {
    $("title").textContent = say("Zen Usage Board", "Zen 用量面板");
    $("accountsTitle").textContent = tableMode === "exit"
      ? say("Egress usage", "出口用量")
      : say("Node usage", "节点用量");
    for (const b of $("tableModes").querySelectorAll("button")) {
      b.textContent = b.dataset.mode === "node" ? say("By node", "节点聚合") : say("By egress", "出口地址聚合");
      b.classList.toggle("active", b.dataset.mode === tableMode);
    }
    $("thPrimary").textContent = tableMode === "exit" ? say("Exit address", "出口 IP") : say("Proxy node", "代理节点");
    $("thSecondary").textContent = tableMode === "exit" ? say("Proxy node", "代理节点") : say("Exit address", "出口地址");
    $("thToday").textContent = say("Today", "今日");
    $("thStatus").textContent = say("Status", "状态");
    $("thAccounts").textContent = say("Accounts (carriers)", "账号（载体）");
    $("acctSearch").placeholder = say("Search node / exit / account / status…", "搜索节点 / 出口 / 账号 / 状态…");
    $("sub").textContent = say("OpenCode Zen Free · today's tokens by local hour", "OpenCode Zen Free · 今日 Token 按本地小时统计");
    $("chartTitle").textContent = say("Today's tokens", "今日 Token");
    $("note").textContent = say("From Magpie's usage.jsonl; only actual use counts.", "数据来自 Magpie 的 usage.jsonl；只统计实际用量。");
    $("sync").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("doctor").textContent = say("Health report", "体检报告");
    $("syncTitle").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("proxyDefault").textContent = say("Deduped only", "仅去重代理");
    $("proxyAll").textContent = say("Select all", "全选");
    $("proxyNone").textContent = say("Clear", "清空");
    $("syncCancel").textContent = say("Cancel", "取消");
    $("reportTitle").textContent = say("Health report", "体检报告");
    for (const b of $("dimTabs").querySelectorAll("button")) {
      b.textContent = b.dataset.dim === "all" ? say("All", "全部") : b.dataset.dim === "node" ? say("Proxy node", "代理节点") : say("Exit IP", "出口 IP");
    }
  }

  async function refresh() {
    try {
      const params = new URLSearchParams({ dim });
      if (selectedKey) params.set("key", selectedKey);
      const d = await api(`api/usage?${params}`);
      const wanted = selectedKey;
      renderGroupPick(d);
      if (dim !== "all" && d.groups?.length && wanted !== selectedKey) return await refresh();
      currentUsage = d;
      draw(d);
      applyAccountFilter();
    } catch (error) {
      $("status").textContent = say("Couldn't read usage", "读取用量失败") + `: ${error.message}`;
    }
  }

  function stat(label, value) {
    const box = document.createElement("div");
    box.className = "stat";
    const b = document.createElement("b");
    b.textContent = String(value ?? 0);
    const s = document.createElement("span");
    s.textContent = label;
    box.append(b, s);
    return box;
  }

  function renderDoctor(r) {
    const t = r.totals || {};
    $("reportAt").textContent = r.at ? new Date(r.at).toLocaleString() : "";
    $("reportStats").replaceChildren(
      stat(say("Subscriptions", "订阅"), t.subscriptions),
      stat(say("Slots", "槽位"), t.slots),
      stat(say("Nodes", "可用节点"), t.healthyNodes),
      stat(say("Egress", "独立出口"), t.distinctAddresses),
      stat(say("Cooling", "冷却"), t.cooling),
      stat(say("Findings", "发现"), t.findings),
    );
    $("reportSubs").replaceChildren(...(r.subscriptions || []).map((s) => {
      const box = document.createElement("div");
      box.className = "report-sub";
      const name = document.createElement("b");
      name.textContent = s.name || s.id || "";
      const meta = document.createElement("div");
      meta.className = "meta";
      const gb = (n) => (Number(n) > 0 ? `${(Number(n) / 1e9).toFixed(1)} GB` : "—");
      const parts = [
        say(`Slots ${s.slots}/${s.targetSlots}`, `槽位 ${s.slots}/${s.targetSlots}`),
        say(`Nodes ${s.healthy}/${s.total}`, `可用节点 ${s.healthy}/${s.total}`),
        say(`Egress ${s.distinctAddresses}`, `独立出口 ${s.distinctAddresses}`),
        say(`Traffic ${gb(s.traffic?.used)}/${gb(s.traffic?.total)}`, `流量 ${gb(s.traffic?.used)}/${gb(s.traffic?.total)}`),
      ];
      if (s.expire) parts.push(`${say("Until", "到期")} ${new Date(s.expire * 1000).toISOString().slice(0, 10)}`);
      if (s.rotateMin) parts.push(`${say("Rotate", "轮转")} ${s.rotateMin}m`);
      meta.textContent = parts.join(" · ");
      box.append(name, meta);
      return box;
    }));
    const findings = Array.isArray(r.findings) ? r.findings : [];
    if (!findings.length) {
      const li = document.createElement("li");
      li.className = "ok";
      li.textContent = zh ? "✓ 未发现问题" : "✓ No problems found";
      $("reportFindings").replaceChildren(li);
    } else {
      $("reportFindings").replaceChildren(...findings.map((f) => {
        const li = document.createElement("li");
        li.className = f.level || "info";
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = f.level === "error" ? (zh ? "错误" : "ERR") : f.level === "warn" ? (zh ? "注意" : "WARN") : (zh ? "提示" : "INFO");
        const text = document.createElement("span");
        text.textContent = f.text || f.code || "";
        li.append(badge, text);
        return li;
      }));
    }
    $("reportCard").hidden = false;
  }

  async function doctor() {
    const b = $("doctor");
    b.disabled = true;
    $("status").textContent = say("Reading local state…", "正在读取本地状态…");
    try {
      renderDoctor(await api(`api/doctor-json?lang=${zh ? "zh" : "en"}`));
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  function selectedProxyRefs() {
    return [...$("proxyList").querySelectorAll("input:checked")].map((x) => x.value);
  }

  function updateProxyCount() {
    const n = selectedProxyRefs().length;
    $("proxyCount").textContent = zh ? `已选 ${n} 个` : `${n} selected`;
    $("syncConfirm").textContent = zh ? `确认同步 ${n} 个代理` : `Sync ${n} proxies`;
    $("syncConfirm").disabled = n === 0;
  }

  function renderProxyList() {
    $("proxyList").replaceChildren(...proxyRows.map((p) => {
      const row = document.createElement("label");
      row.className = "proxy-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = p.ref;
      cb.checked = !!p.selected;
      cb.onchange = updateProxyCount;
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = p.name + (p.isGroup ? ` (${p.memberCount})` : "") + (p.defaultSelected ? (zh ? " · 去重保留" : " · deduped") : "");
      name.title = name.textContent;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = [p.address, p.exitIp].filter(Boolean).join(" · ");
      row.append(cb, name, meta);
      return row;
    }));
    updateProxyCount();
  }

  function closeSyncModal() { $("syncModal").hidden = true; }

  async function sync() {
    $("status").textContent = "";
    $("syncModal").hidden = false;
    $("proxyList").replaceChildren();
    try {
      const d = await api(`api/proxies?lang=${zh ? "zh" : "en"}`);
      proxyRows = (d.proxies || []).map((p) => ({ ...p, selected: !!p.defaultSelected }));
      $("syncNote").textContent = d.label || (zh ? "默认仅勾选去重后的代理" : "Only deduplicated proxies are selected by default");
      renderProxyList();
    } catch (error) {
      $("status").textContent = error.message;
      closeSyncModal();
    }
  }

  async function confirmSync() {
    const refs = selectedProxyRefs();
    if (!refs.length) return;
    const b = $("syncConfirm");
    b.disabled = true;
    $("status").textContent = say("Syncing…", "正在同步…");
    try {
      const r = await api("api/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proxies: refs }),
      });
      $("status").textContent = r.message || r.error || "";
      closeSyncModal();
      await Promise.all([refresh(), refreshAccounts()]);
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
      updateProxyCount();
    }
  }

  words();
  $("dimTabs").onclick = (event) => {
    const b = event.target.closest("button[data-dim]");
    if (!b || b.dataset.dim === dim) return;
    dim = b.dataset.dim;
    selectedKey = "";
    if (dim === "node" || dim === "exit") tableMode = dim;
    for (const x of $("dimTabs").querySelectorAll("button")) x.classList.toggle("active", x === b);
    words();
    filterAccounts();
    refresh();
  };
  $("groupPick").onchange = (event) => { selectedKey = event.target.value; refresh(); };
  $("tableModes").onclick = (event) => {
    const b = event.target.closest("button[data-mode]");
    if (!b || b.dataset.mode === tableMode) return;
    tableMode = b.dataset.mode;
    words();
    filterAccounts();
  };
  $("acctSearch").oninput = filterAccounts;
  $("prevPage").onclick = () => { if (page > 1) { page--; renderAccountPage(); } };
  $("nextPage").onclick = () => { if (page * PAGE_SIZE < filteredRows.length) { page++; renderAccountPage(); } };
  $("sync").onclick = sync;
  $("doctor").onclick = doctor;
  $("syncClose").onclick = closeSyncModal;
  $("syncCancel").onclick = closeSyncModal;
  $("syncModal").onclick = (event) => { if (event.target === $("syncModal")) closeSyncModal(); };
  $("syncConfirm").onclick = confirmSync;
  $("proxyDefault").onclick = () => { proxyRows.forEach((p) => { p.selected = !!p.defaultSelected; }); renderProxyList(); };
  $("proxyAll").onclick = () => { proxyRows.forEach((p) => { p.selected = true; }); renderProxyList(); };
  $("proxyNone").onclick = () => { proxyRows.forEach((p) => { p.selected = false; }); renderProxyList(); };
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
