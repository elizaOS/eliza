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
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const active = tabs?.[0];
      if (!active?.id) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }
      try {
        const snapshot = await ext.tabs.sendMessage(active.id, { type: "extract_dom_snapshot" });
        sendResponse({ ok: true, snapshot });
      } catch {
        sendResponse({
          ok: true,
          snapshot: {
            url: active.url ?? "",
            title: active.title ?? "",
            text: active.title ?? "",
            selection: ""
          }
        });
      }
      return;
    }

    const reply = await sendNative(message);
    sendResponse(reply);
  })();
  return true;
});
