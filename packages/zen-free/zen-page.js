// Magpie's plugin page is sandboxed and cannot fetch its service. It can,
// however, navigate itself to the service; the service then serves the real
// dashboard with a CSP that allows its own API calls.
(async () => {
  const service = String(globalThis.magpie?.service || "");
  let opts = {};
  try {
    await globalThis.magpie.ready;
    opts = await globalThis.magpie.options.get();
  } catch {}
  const base = String(service || `http://127.0.0.1:${Number(opts.port) || 34897}`).replace(/\/+$/, "");
  const lang = String(globalThis.magpie?.theme?.lang || "en");
  // The sandboxed page knows the window's origin even though it cannot use
  // it for fetch. Hand it to the service so row refresh can ask Magpie's own
  // quota API instead of the gateway (whose address MAGPIE_ADDR names).
  const params = new URLSearchParams({ lang, app: location.origin });
  globalThis.magpie.onAction?.(({ id }) => { params.set("action", id); });
  await new Promise((r) => setTimeout(r, 120));
  location.replace(`${base}/?${params}`);
})().catch((error) => {
  document.body.textContent = `OpenCode Zen Free: ${error?.message || error}`;
});
