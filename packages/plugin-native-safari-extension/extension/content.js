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

  // spec/nativeSafariExtension/index.md, "Blocked domains are never permitted or captured"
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

  function actionEffect(action, current) {
    if (action.kind === "navigate") {
      const destination = new URL(action.url);
      if (destination.protocol !== "https:" || destination.username || destination.password ||
          destination.hostname !== action.destinationHost) return;
      return () => location.assign(destination.href);
    }
    if (action.kind === "scroll") {
      const top = Number(action.value || 420);
      if (!Number.isFinite(top)) return;
      return () => window.scrollBy({ top, behavior: "smooth" });
    }
    if (!action.selector) return;
    const target = document.querySelector(action.selector);
    if (!target?.isConnected) return;
    const sameOrigin = address => new URL(address, location.href).origin === new URL(location.href).origin;
    if (action.kind === "click" && typeof target.click === "function") {
      const link = target.closest?.("a[href],area[href]");
      if (link && !sameOrigin(link.href)) return;
      if (target.type === "submit" && target.form &&
          !sameOrigin(target.hasAttribute("formaction") ? target.formAction : target.form.action)) return;
      return () => target.click();
    }
    if (action.kind === "submit") {
      if (typeof target.action !== "string" || !sameOrigin(target.action)) return;
      if (typeof target.requestSubmit === "function") return () => target.requestSubmit();
      if (typeof target.submit === "function") return () => target.submit();
    }
    if (action.kind === "type" && typeof target.focus === "function" && "value" in target) {
      return () => {
        target.focus();
        if (!current() || !target.isConnected) throw new Error("Safari document changed");
        target.value = action.value || "";
        target.dispatchEvent(new Event("input", { bubbles: true }));
        if (!current() || !target.isConnected) throw new Error("Safari document changed");
        target.dispatchEvent(new Event("change", { bubbles: true }));
      };
    }
  }

  async function dispatchAction(action, current, url) {
    if (action.kind === "extract") {
      if (!current()) return "refused";
      const capture = await captureSnapshot("manual", url).catch(() => null);
      if (!capture?.snapshot || !current()) return "refused";
      try {
        const res = await ext.runtime.sendMessage({ type: "capture_page", ...capture.snapshot });
        return res?.ok === true ? "dispatched" : "refused";
      } catch {
        return "unknown";
      }
    }
    let apply;
    try {
      apply = actionEffect(action, current);
    } catch {
      return "refused";
    }
    if (!apply || !current()) return "refused";
    try {
      apply();
      return "dispatched";
    } catch {
      return "unknown";
    }
  }

  async function runApprovedActions(instance, url, current) {
    while (current()) {
      const reply = await ext.runtime.sendMessage({ type: "claim_action", url, document: instance });
      if (reply?.ok !== true || !reply.action || !reply.scope) return;
      const action = reply.action;
      const outcome = current() ? await dispatchAction(action, current, url) : "refused";
      const receipt = await ext.runtime.sendMessage({
        type: "finish_action", scope: reply.scope, document: instance, id: action.id, claim: action.claim, outcome
      });
      if (receipt?.ok !== true || outcome !== "dispatched" || action.kind === "navigate") return;
    }
  }

  function watchApprovedActions() {
    const instance = globalThis.crypto?.randomUUID?.();
    if (!instance) return;
    let live = true;
    let foreground = false;
    let generation = 0;
    let queued = false;
    let running = false;
    const visible = () => live && document.visibilityState === "visible" && document.hasFocus();

    async function drain() {
      if (running) return;
      running = true;
      try {
        while (queued && foreground) {
          queued = false;
          const url = location.href;
          const ticket = generation;
          const current = () => ticket === generation && visible() && location.href === url;
          await runApprovedActions(instance, url, current).catch(() => {});
        }
      } finally {
        running = false;
      }
    }

    function update(next = visible()) {
      if (foreground === next) return;
      foreground = next;
      generation++;
      queued = next;
      if (next) void drain();
    }

    window.addEventListener("focus", () => update());
    window.addEventListener("blur", () => update(false));
    document.addEventListener("visibilitychange", () => update());
    window.addEventListener("pagehide", () => { live = false; update(false); });
    window.addEventListener("pageshow", () => { live = true; update(); });
    update();
  }

  async function boot() {
    try {
      const capture = await captureSnapshot("passive");
      if (!capture) return;
      const { status, snapshot } = capture;
      if (status?.overlayPillEnabled !== false) {
        mountFloatingPill();
      }
      if (snapshot) {
        await ext.runtime.sendMessage({ type: "capture_page", passive: true, ...snapshot });
      }
    } finally {
      watchApprovedActions();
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
          <button class="btn primary" id="bsBtn"
            data-story='spec/nativeSafariExtension/index.md, "Story: Capture allowed Safari pages while never reading blocked domains"'
            data-quint="mayCaptureSafariPage">BS & Fee Check</button>
          <button class="btn" id="saveBtn"
            data-story='spec/nativeSafariExtension/index.md, "Story: Capture allowed Safari pages while never reading blocked domains"'
            data-quint="mayCaptureSafariPage">Save Page</button>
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

  boot().catch(() => {});
})();
