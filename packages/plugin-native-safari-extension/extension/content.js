(() => {
  if (globalThis.__elizaSafariCopilotMounted) return;
  globalThis.__elizaSafariCopilotMounted = true;

  const ext = globalThis.browser ?? globalThis.chrome;

  function extractSnapshot() {
    const title = document.title || location.hostname;
    const selection = String(window.getSelection?.() || "").trim();
    const rawText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 12000);
    return {
      url: location.href,
      domain: location.hostname,
      title,
      text: rawText,
      selection
    };
  }

  async function captureSnapshot(purpose, expectedURL = location.href) {
    if (location.href !== expectedURL) return null;
    const domain = location.hostname;
    let current = true;
    const retire = () => { current = false; };
    window.addEventListener("pagehide", retire, { once: true });
    try {
      const status = await ext.runtime.sendMessage({ type: "get_status", pageCapture: { domain, purpose } });
      const permission = status?.pageCapture;
      const admitted = current && location.href === expectedURL && status?.ok === true &&
        permission?.allowed === true && permission.domain === domain && permission.purpose === purpose;
      return { status, snapshot: admitted ? extractSnapshot() : undefined };
    } catch {
      return null;
    } finally {
      window.removeEventListener("pagehide", retire);
    }
  }

  function executeApprovedAction(action) {
    try {
      if (action.kind === "navigate" && action.url) {
        location.assign(action.url);
        return { ok: true };
      }
      if (action.kind === "scroll") {
        window.scrollBy({ top: Number(action.value || 420), behavior: "smooth" });
        return { ok: true };
      }
      if (!action.selector) return { ok: false, error: "Missing selector" };
      const el = document.querySelector(action.selector);
      if (!el) return { ok: false, error: "Element not found" };

      if (action.kind === "click") {
        el.click();
        return { ok: true };
      }
      if (action.kind === "type") {
        el.focus();
        el.value = action.value || "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true };
      }
      if (action.kind === "submit") {
        if (typeof el.requestSubmit === "function") el.requestSubmit();
        else el.submit?.();
        return { ok: true };
      }
      return { ok: false, error: "Unknown action kind" };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  function mountFloatingPill() {
    const host = document.createElement("div");
    host.id = "eliza-safari-copilot-root";
    host.style.cssText = "position:fixed;right:14px;bottom:18px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,sans-serif;";
    const shadow = host.attachShadow({ mode: "closed" });

    shadow.innerHTML = `
      <style>
        .pill {
          display:flex;align-items:center;gap:6px;padding:9px 13px;border-radius:999px;
          background:rgba(16,18,24,0.92);color:#fff;border:1px solid rgba(255,255,255,0.16);
          box-shadow:0 8px 24px rgba(0,0,0,0.32);font-size:13px;font-weight:600;cursor:pointer;
          backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);
        }
        .dot { width:8px;height:8px;border-radius:50%;background:#fa732e; }
        .panel {
          display:none;width:300px;max-width:calc(100vw - 28px);margin-bottom:8px;padding:12px;
          border-radius:16px;background:rgba(16,18,24,0.96);color:#f3f4f6;
          border:1px solid rgba(255,255,255,0.14);box-shadow:0 16px 40px rgba(0,0,0,0.45);
          font-size:13px;line-height:1.4;
        }
        .panel.open { display:block; }
        .row { display:flex;gap:6px;margin-top:8px; }
        .btn {
          flex:1;padding:7px 10px;border-radius:10px;border:none;font-size:12px;font-weight:600;
          cursor:pointer;background:#262936;color:#fff;
        }
        .btn.primary { background:#fa732e;color:#fff; }
        .out {
          margin-top:10px;max-height:180px;overflow:auto;white-space:pre-wrap;
          font-size:12px;color:#d1d5db;background:rgba(255,255,255,0.05);padding:8px;border-radius:10px;
        }
      </style>
      <div class="panel" id="panel">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>Eliza Co-Pilot</strong>
          <span id="status" style="font-size:11px;color:#9ca3af;">On-Device</span>
        </div>
        <div class="row">
          <button class="btn primary" id="bsBtn">BS & Fee Check</button>
          <button class="btn" id="saveBtn">Save Page</button>
        </div>
        <div class="out" id="out">Tap BS & Fee Check to scan this page against your local memory graph.</div>
      </div>
      <button class="pill" id="toggle"><span class="dot"></span>Eliza</button>
    `;

    const panel = shadow.getElementById("panel");
    const out = shadow.getElementById("out");
    const status = shadow.getElementById("status");

    shadow.getElementById("toggle").addEventListener("click", () => {
      panel.classList.toggle("open");
    });

    shadow.getElementById("bsBtn").addEventListener("click", async () => {
      out.textContent = "Analyzing page on-device…";
      const snap = (await captureSnapshot("manual"))?.snapshot;
      if (!snap) { out.textContent = "This page is unavailable to Eliza."; return; }
      const res = await ext.runtime.sendMessage({ type: "bs_check_page", ...snap });
      status.textContent = res?.engine || "On-Device";
      out.textContent = res?.answer || res?.error || "Done.";
    });

    shadow.getElementById("saveBtn").addEventListener("click", async () => {
      out.textContent = "Saving to Memory Graph…";
      const snap = (await captureSnapshot("manual"))?.snapshot;
      if (!snap) { out.textContent = "This page is unavailable to Eliza."; return; }
      const res = await ext.runtime.sendMessage({ type: "capture_page", ...snap });
      out.textContent = res?.ok ? `Saved (${res.kind}): ${res.summary}` : (res?.reason || res?.error || "Could not save.");
    });

    document.documentElement.appendChild(host);
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "extract_dom_snapshot" && typeof msg.url === "string") {
      captureSnapshot("manual", msg.url).then(capture => sendResponse(capture?.snapshot ?? null));
      return true;
    }
  });

  async function boot() {
    const capture = await captureSnapshot("passive");
    if (!capture) return;
    const { status, snapshot } = capture;
    if (status?.overlayPillEnabled !== false) {
      mountFloatingPill();
    }
    if (snapshot) {
      await ext.runtime.sendMessage({ type: "capture_page", passive: true, ...snapshot });
    }
    const pending = await ext.runtime.sendMessage({
      type: "get_pending_actions",
      domain: location.hostname
    });
    if (Array.isArray(pending?.actions)) {
      for (const action of pending.actions) {
        executeApprovedAction(action);
        await ext.runtime.sendMessage({ type: "complete_action", id: action.id });
      }
    }
  }

  boot().catch(() => {});
})();
