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
      typeof message.document !== "string") return { ok: false };

  const claimant = { document: message.document, tab };
  if (message.type === "finish_action") {
    const { host, urlDigest } = message.scope ?? {};
    if (typeof host !== "string" || typeof urlDigest !== "string" || !/^[a-f0-9]{64}$/.test(urlDigest)) {
      return { ok: false };
    }
    return sendNative({
      type: "finish_action", ...claimant, host, urlDigest, id: message.id, claim: message.claim, outcome: message.outcome
    });
  }
  if (typeof sender.url !== "string" || sender.url !== message.url) return { ok: false };

  let scope;
  try {
    const address = new URL(sender.url);
    if (address.protocol !== "https:" || address.username || address.password || !address.hostname) return { ok: false };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address.href));
    scope = {
      host: address.hostname,
      urlDigest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
    };
  } catch {
    return { ok: false };
  }

  async function inFront() {
    try {
      const [active] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
      return active?.id === tab && active.url === sender.url;
    } catch {
      return false;
    }
  }

  if (!(await inFront())) return { ok: false };
  const reply = await sendNative({ type: "claim_action", ...claimant, ...scope });
  if (reply?.ok !== true || !reply.action) return reply;
  if (await inFront()) return { ...reply, scope };

  const { id, claim } = reply.action;
  await sendNative({ type: "finish_action", ...claimant, ...scope, id, claim, outcome: "refused" });
  return { ok: false };
}

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== "object") {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }

    // spec/nativeSafariExtension/index.md, "Blocked domains are never permitted or captured"
    if (message.type === "get_active_tab_context") {
      // Only an extension page (the popup) may ask for the active tab's snapshot.
      // A content script's sender carries its own tab; answering it would hand the
      // active tab's page text to a script running in some other tab.
      if (sender.tab !== undefined) {
        sendResponse({ ok: false, error: "This page is unavailable to Eliza." });
        return;
      }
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
