// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { CROSS_SITE_WINDOW_MS, sameSite, violates } from "../browser/src/effect-watch.mjs";

describe('network effect watch same-site classification (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("treats trailing-dot FQDN and mixed-case variants of the page host as same-site", () => {
    expect(sameSite("bank.example.", "bank.example")).toBe(true);
    expect(sameSite("api.bank.example.", "www.bank.example")).toBe(true);
    expect(sameSite("API.BANK.EXAMPLE", "bank.example")).toBe(true);
  });

  it("does not allow a trailing-dot FQDN to bypass same-site write or telemetry violation checks", () => {
    expect(
      violates(
        { url: "https://bank.example./api/transfer", method: "POST", type: "xmlhttprequest" },
        "https://bank.example",
        "click",
        CROSS_SITE_WINDOW_MS + 1000,
      ),
    ).toBe(true);
    expect(
      violates(
        { url: "https://bank.example./beacon", method: "POST", type: "ping" },
        "https://bank.example",
        "click",
        0,
      ),
    ).toBe(true);
  });

  it("does not treat distinct IPv4 hosts sharing trailing octets or empty hosts as same-site", () => {
    expect(sameSite("127.0.0.1", "10.0.0.1")).toBe(false);
    expect(sameSite("192.168.1.1", "10.0.1.1")).toBe(false);
    expect(sameSite("1.2.3.4", "evil.3.4")).toBe(false);
    expect(sameSite("", "")).toBe(false);
    expect(sameSite("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(
      violates(
        { url: "https://10.0.0.1/data", method: "GET", type: "xmlhttprequest" },
        "https://127.0.0.1",
        "click",
        0,
      ),
    ).toBe(true);
  });
});
