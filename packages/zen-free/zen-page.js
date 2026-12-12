// OpenCode Zen Free's own Magpie window page. It asks the plugin's local
// service for today's hourly token figures and for the two channel-level
// operations; nothing here reaches a vendor or reads a credential.
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  let base = "";
  let lang = "en";
  let timer = 0;

  const zh = () => lang === "zh" || lang === "zh-TW";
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

  async function api(path, init = {}) {
    const r = await fetch(`${base}${path}`, {
      ...init,
      ...(init.method === "POST" ? { headers: { "content-type": "application/json", ...(init.headers || {}) } } : {}),
    });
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
    const chart = $("chart");
    chart.replaceChildren(...hours.map((v, h) => {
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
    chart.setAttribute("aria-label", say("Tokens used per hour today", "今日每小时使用的 Token"));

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

  function words() {
    lang = String(globalThis.magpie?.theme?.lang || document.documentElement.lang || "en");
    $("title").textContent = "OpenCode Zen Free";
    $("sub").textContent = say("Today's tokens by local hour, with no guessed quota", "今日 Token 按本地小时统计，不估算总额度");
    $("chartTitle").textContent = say("Today's tokens", "今日 Token");
    $("note").textContent = say(
      "From Magpie's usage.jsonl; only this account's actual use counts.",
      "数据来自 Magpie 的 usage.jsonl；只统计每个账号当天实际用量。",
    );
    $("sync").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("doctor").textContent = say("Health report", "体检报告");
  }

  async function refresh() {
    try {
      draw(await api("/api/usage"));
    } catch (error) {
      $("status").textContent = say("Couldn't read usage", "读取用量失败") + `: ${error.message}`;
    }
  }

  async function sync() {
    const b = $("sync");
    b.disabled = true;
    $("status").textContent = say("Syncing…", "正在同步…");
    try {
      const r = await api("/api/sync", { method: "POST", body: "{}" });
      $("status").textContent = r.message || r.error || "";
      await refresh();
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
      $("report").textContent = await api(`/api/doctor?lang=${zh() ? "zh" : "en"}`);
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  const start = () => { if (!timer) timer = setInterval(refresh, 5000); };
  const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };

  (async () => {
    await globalThis.magpie.ready;
    globalThis.magpie.onTheme?.(words);
    const opts = await globalThis.magpie.options.get().catch(() => ({}));
    base = globalThis.magpie.service || `http://127.0.0.1:${Number(opts.port) || 34897}`;
    words();
    $("sync").onclick = sync;
    $("doctor").onclick = doctor;
    globalThis.magpie.onVisibility?.(async (visible) => {
      if (visible) { await refresh(); start(); } else stop();
    });
    globalThis.magpie.onAction?.(({ id }) => {
      if (id === "sync") sync();
      else if (id === "doctor") doctor();
    });
    await refresh();
    start();
  })().catch((error) => {
    $("status").textContent = String(error?.message || error);
  });
})();
