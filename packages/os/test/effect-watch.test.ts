// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import {
  CROSS_SITE_WINDOW_MS,
  createEffectWatch,
  sameSite,
  violates,
} from "../browser/src/effect-watch.mjs";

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

describe("network effect watch service-worker attribution", () => {
  it("does not pin a service worker request on the task tab when another tab on the site was open before the worker started", async () => {
    const listeners: Record<string, (details: never) => void> = {};
    const on = (name: string) => ({
      addListener: (fn: (details: never) => void) => {
        listeners[name] = fn;
      },
    });
    const watch = createEffectWatch({
      webRequest: { onBeforeRequest: on("request") },
      webNavigation: {
        onCreatedNavigationTarget: on("target"),
        onCommitted: on("committed"),
      },
      tabs: {
        onRemoved: on("removed"),
        // Both tabs were open before this worker started, so neither
        // commits after the listeners register.
        query: async () => [
          { id: 1, url: "https://bank.example/" },
          { id: 2, url: "https://bank.example/account" },
        ],
      },
    });
    // Let the seeding query settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    watch.arm(1, {
      origin: "https://bank.example",
      guidanceScope: "s",
      expiresAt: Date.now() + 60000,
    });
    listeners.request({
      tabId: -1,
      initiator: "https://bank.example",
      url: "https://bank.example/api/transfer",
      method: "POST",
      type: "xmlhttprequest",
      timeStamp: Date.now() + 1000,
    } as never);
    expect(watch.read(1, "s")).toBeNull();
  });
  it("still creates the watch when tabs.query throws synchronously", async () => {
    const on = () => ({ addListener: () => {} });
    let watch: ReturnType<typeof createEffectWatch> | undefined;
    expect(() => {
      watch = createEffectWatch({
        webRequest: { onBeforeRequest: on() },
        webNavigation: {
          onCreatedNavigationTarget: on(),
          onCommitted: on(),
        },
        tabs: {
          onRemoved: on(),
          query: () => {
            throw new Error("tabs unavailable");
          },
        },
      });
    }).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(watch).toBeDefined();
  });

});
