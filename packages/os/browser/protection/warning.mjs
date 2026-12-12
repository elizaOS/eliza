// spec/os/browser/protection.md, "The warning shows the oldest known publication date when a loaded list was published more than seven days ago"
import { publishedListIsStale } from "#protection-model";
const address = location.hash.slice(1),
  host = document.querySelector("#host");
try {
  host.textContent = new URL(address).hostname;
} catch {
  host.textContent = "Invalid address";
  document.querySelector("#ask").disabled = true;
}
const { protection } = await chrome.storage.local
  .get("protection")
  .catch(() => ({}));
const publication = new Date(
  protection?.status === "current" && Number.isSafeInteger(protection.publishedAt)
    ? protection.publishedAt
    : NaN,
);
const publishedAt = publication.getTime();
document.querySelector("#status").textContent =
  (protection?.status === "current"
    ? "The page has not been opened."
    : "The page has not been opened. Protection updates are unavailable; this warning uses the last saved list.") +
  (Number.isFinite(publishedAt) && publishedListIsStale(publishedAt, Date.now())
    ? ` The oldest dated list was published on ${publication.toISOString().slice(0, 10)}. It may miss newer sites.`
    : "");
document.querySelector("#back").onclick = () =>
  history.length > 1
    ? history.back()
    : chrome.tabs.update({ url: "chrome://newtab/" });
document.querySelector("#ask").onclick = () => {
  document.querySelector("#confirmation").hidden = false;
  document.querySelector("#ask").hidden = true;
  document.querySelector("#cancel").focus();
};
document.querySelector("#cancel").onclick = () => {
  document.querySelector("#confirmation").hidden = true;
  document.querySelector("#ask").hidden = false;
  document.querySelector("#ask").focus();
};
// spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"
document.querySelector("#confirm").onclick = async () => {
  const button = document.querySelector("#confirm");
  button.disabled = true;
  try {
    const reply = await chrome.runtime.sendMessage({
      type: "open-temporarily",
    });
    if (!reply?.ok) throw Error("Navigation failed");
  } catch {
    document.querySelector("#status").textContent =
      "This page could not be opened. Go back and use a trusted address.";
    document.querySelector("#back").focus();
  } finally {
    button.disabled = false;
  }
};
if (window.top !== window.self) document.querySelector("#ask").hidden = true;
