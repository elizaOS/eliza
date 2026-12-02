const ext = globalThis.browser ?? globalThis.chrome;

async function sendNative(payload) {
  try {
    return await ext.runtime.sendNativeMessage("application.id", payload);
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== "object") {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }

    if (message.type === "get_active_tab_context") {
      try {
        const [active] = await ext.tabs.query({ active: true, currentWindow: true });
        if (active?.id === undefined || !active.url) {
          sendResponse({ ok: false, error: "No active tab" });
          return;
        }
        const snapshot = await ext.tabs.sendMessage(active.id, { type: "extract_dom_snapshot", url: active.url });
        const [current] = await ext.tabs.query({ active: true, currentWindow: true });
        if (snapshot?.url === active.url && current?.id === active.id && current.url === active.url) {
          sendResponse({ ok: true, snapshot });
          return;
        }
      } catch {
      }
      sendResponse({ ok: false, error: "This page is unavailable to Eliza." });
      return;
    }

    const reply = await sendNative(message);
    sendResponse(reply);
  })();
  return true;
});
