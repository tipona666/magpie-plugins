// OpenCode Zen Free's Usage-page panel: draw today's tokens by local hour.
// Magpie inlines this file into the panel's sandboxed frame, so there are no
// imports and no network calls; the figures come from usage-panel-data.js,
// which the plugin writes from Magpie's own usage.jsonl.
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const zh = () => /^zh/i.test((globalThis.magpie?.theme?.lang) || document.documentElement.lang || "");
  const say = (en, cn) => zh() ? cn : en;

  function fmt(n) {
    const v = Math.max(0, Number(n) || 0);
    if (!v) return "0M";
    const m = v / 1e6;
    if (m < 0.001) return "<0.001M";
    const d = m < 1 ? 3 : m < 10 ? 2 : m < 100 ? 1 : 0;
    const s = m.toFixed(d);
    return `${d ? s.replace(/\.?0+$/, "") : s}M`;
  }

  function draw() {
    const d = globalThis.__zenFreeTokenPanel || {};
    const hours = Array.isArray(d.hours) && d.hours.length === 24
      ? d.hours.map((x) => Math.max(0, Number(x) || 0))
      : new Array(24).fill(0);
    const sum = hours.reduce((a, b) => a + b, 0);
    const total = Number.isFinite(Number(d.total)) ? Number(d.total) : sum;
    const peak = Math.max(1, ...hours);
    const chart = $("zf-chart");
    const cols = [];
    hours.forEach((v, h) => {
      const col = document.createElement("div");
      col.className = "zf-col";
      const bar = document.createElement("div");
      bar.className = "zf-bar";
      bar.style.height = `${v > 0 ? Math.max(2, (100 * v) / peak) : 0}%`;
      bar.style.display = v ? "" : "none";
      const val = document.createElement("div");
      val.className = "zf-val";
      val.textContent = v ? fmt(v) : "";
      col.title = `${pad(h)}:00–${pad(h)}:59 · ${fmt(v)} tokens`;
      col.append(bar, val);
      cols.push(col);
    });
    chart.replaceChildren(...cols);
    chart.setAttribute("aria-label", say("Tokens used per hour today", "今日每小时使用的 Token"));

    const axis = $("zf-axis");
    axis.replaceChildren(...[0, 4, 8, 12, 16, 20].map((h) => {
      const s = document.createElement("span");
      s.textContent = `${pad(h)}:00`;
      return s;
    }));

    $("zf-title").textContent = say("OpenCode Zen Free · Today", "OpenCode Zen Free · 今日");
    $("zf-day").textContent = d.day || "";
    $("zf-total").textContent = fmt(total);
    $("zf-unit").textContent = say("tokens today", "今日 Token");
    $("zf-accounts").textContent = d.accounts ? say(`· ${d.accounts} accounts`, `· ${d.accounts} 个账号`) : "";
    $("zf-note").textContent = say(
      "Hourly tokens from Magpie usage.jsonl · local time · no quota known",
      "每小时 Token 来自 Magpie 的 usage.jsonl · 本地时间 · 无总额度估算",
    );
  }

  function load() {
    // A cache-busted classic script is how a sandboxed panel re-reads its own
    // data file. The plugin writes it as the usage cards are read.
    const s = document.createElement("script");
    s.src = `usage-panel-data.js?v=${Date.now()}`;
    s.onload = () => { draw(); s.remove(); };
    s.onerror = () => { draw(); s.remove(); };
    // appendChild is the method Magpie's inlining bridge patches, so the
    // sandboxed frame can fetch this file through the window.
    document.head.appendChild(s);
  }

  draw();
  load();
  // Keep refreshing even when the page first reports itself hidden: that
  // first load can race the bridge's setup, and the panel would sit at 0M.
  setInterval(load, 5000);
  if (globalThis.magpie?.onVisibility) globalThis.magpie.onVisibility((visible) => { if (visible) load(); });
  if (globalThis.magpie?.ready) globalThis.magpie.ready.then(() => { draw(); load(); }).catch(() => {});
})();
