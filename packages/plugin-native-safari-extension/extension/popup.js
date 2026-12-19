const ext = globalThis.browser ?? globalThis.chrome;
const out = document.getElementById("output");
const badge = document.getElementById("engineBadge");
const statsBar = document.getElementById("statsBar");
const questionInput = document.getElementById("questionInput");

async function loadStatus() {
  const status = await ext.runtime.sendMessage({ type: "get_status" });
  if (status?.ok) {
    badge.textContent = status.engine || "On-Device";
    const s = status.stats || {};
    statsBar.textContent = `${s.total ?? 0} memories · ${s.safari ?? 0} Safari · ${s.screenshots ?? 0} screenshots · ${s.places ?? 0} spots`;
  } else {
    statsBar.textContent = "Open the companion iOS app once to initialize local graph.";
  }
}

// spec/nativeSafariExtension/index.md, "Story: Capture allowed Safari pages while never reading blocked domains"
async function getSnapshot() {
  const res = await ext.runtime.sendMessage({ type: "get_active_tab_context" });
  if (res?.ok === true && res.snapshot) return res.snapshot;
  out.textContent = res?.error || "This page is unavailable to Eliza.";
}

document.getElementById("bsBtn").addEventListener("click", async () => {
  out.textContent = "Running on-device BS & fee check…";
  const snap = await getSnapshot();
  if (!snap) return;
  const res = await ext.runtime.sendMessage({ type: "bs_check_page", ...snap });
  out.textContent = res?.answer || res?.error || "No response.";
});

document.getElementById("saveBtn").addEventListener("click", async () => {
  out.textContent = "Indexing page into local SQLite FTS5 graph…";
  const snap = await getSnapshot();
  if (!snap) return;
  const res = await ext.runtime.sendMessage({ type: "capture_page", ...snap });
  out.textContent = res?.ok ? `Saved (${res.kind})\n${res.summary}` : (res?.reason || res?.error || "Save failed.");
  await loadStatus();
});

document.getElementById("askBtn").addEventListener("click", async () => {
  const q = questionInput.value.trim();
  if (!q) return;
  out.textContent = "Thinking…";
  const snap = await getSnapshot();
  if (!snap) return;
  const res = await ext.runtime.sendMessage({ type: "ask_page", question: q, ...snap });
  out.textContent = res?.answer || res?.error || "No answer.";
});

loadStatus().catch(() => {});
