const ext = globalThis.browser ?? globalThis.chrome;

async function sendNative(payload) {
  try {
    return await ext.runtime.sendNativeMessage("application.id", payload);
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

async function actionMessage(message, sender) {
  const tab = sender.tab?.id;
  if (!Number.isSafeInteger(tab) || tab < 0 || sender.frameId !== 0 ||
      typeof message.url !== "string" || typeof message.document !== "string") return { ok: false };

  const scope = { url: message.url, document: message.document, tab };
  if (message.type === "finish_action") {
    return sendNative({
      type: "finish_action", ...scope, id: message.id, claim: message.claim, outcome: message.outcome
    });
  }
  if (sender.url !== scope.url) return { ok: false };

  async function inFront() {
    try {
      const [active] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
      return active?.id === tab && active.url === scope.url;
    } catch {
      return false;
    }
  }

  if (!(await inFront())) return { ok: false };
  const reply = await sendNative({ type: "claim_action", ...scope });
  if (reply?.ok !== true || !reply.action || await inFront()) return reply;

  const { id, claim } = reply.action;
  await sendNative({ type: "finish_action", ...scope, id, claim, outcome: "refused" });
  return { ok: false };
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

    if (message.type === "claim_action" || message.type === "finish_action") {
      sendResponse(await actionMessage(message, sender));
      return;
    }

    const reply = await sendNative(message);
    sendResponse(reply);
  })();
  return true;
});
