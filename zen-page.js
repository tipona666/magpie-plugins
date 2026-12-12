// Magpie's plugin page is sandboxed and cannot fetch its service. It can,
// however, navigate itself to the service; the service then serves the real
// dashboard with a CSP that allows its own API calls.
(async () => {
  let service = "";
  let opts = {};
  let theme = {};
  try {
    await globalThis.magpie.ready;
    // magpie.service is filled by the hello answer: in a browser it is a
    // proxied path under this page, while 127.0.0.1 would be the viewer's
    // own computer. It must be read after ready, not at import time.
    service = String(globalThis.magpie?.service || "");
    theme = globalThis.magpie?.theme || {};
    opts = await globalThis.magpie.options.get();
  } catch {}
  const raw = service || `http://127.0.0.1:${Number(opts.port) || 34897}`;
  const base = new URL(raw, location.href).href.replace(/\/+$/, "");
  const lang = String(theme.lang || "en");
  // A fresh query also defeats any cached dashboard from an older version.
  const params = new URLSearchParams({ lang, v: String(Date.now()) });
  try {
    params.set("theme", JSON.stringify({ dark: !!theme.dark, ...(theme.tokens || {}) }));
  } catch {}
  globalThis.magpie.onAction?.(({ id }) => { params.set("action", id); });
  await new Promise((r) => setTimeout(r, 120));
  location.replace(`${base}/?${params}`);
})().catch((error) => {
  document.body.textContent = `OpenCode Zen Free: ${error?.message || error}`;
});
