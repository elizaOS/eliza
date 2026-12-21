// spec/nativeSystem/index.md, "Story: Follow the device's authority for system controls"
import { describe, expect, it } from "vitest";
import {
  batteryWord,
  localeWord,
  namingWord,
  pageWord,
  readLaunchTarget,
  readLocaleInfo,
  readResetReview,
  readRoleReport,
  readSettingsHandoff,
  readShadeHandoff,
  readSystemFacts,
  readSystemStatus,
  roleWord,
  userWord,
} from "../src/system-words.vibe";

const status = {
  packageName: "ai.eliza.app",
  roles: [
    { role: "dialer", androidRole: "android.app.role.DIALER", held: true, available: true, holders: ["ai.eliza.app"] },
    { role: "home", androidRole: "", held: false, available: true, holders: [] },
  ],
};

describe("native system words", () => {
  it("reads every shipped word and reply shape through the one reader", () => {
    for (const role of ["home", "dialer", "sms", "assistant"]) expect(roleWord(role)).toBe(role);
    for (const page of ["accounts", "wifi", "bluetooth", "mobile", "airplane", "location", "display", "sound", "battery", "about", "developer", "notifications", "privacy", "default-apps", "dnd"]) {
      expect(pageWord(page)).toBe(page);
    }
    for (const locale of ["fr-FR", "en-US", "en-GB", "zh-Hant-TW", "es-419"]) expect(localeWord(locale)).toBe(locale);
    expect(namingWord("ai.eliza.app")).toBe("ai.eliza.app");
    expect(userWord("10")).toBe("10");
    expect(batteryWord(0)).toBe(0);
    expect(batteryWord(100)).toBe(100);
    expect(readLaunchTarget({ packageName: "com.example.app" })).toEqual({ packageName: "com.example.app" });
    expect(readLaunchTarget({ packageName: "com.example.app", activityName: "com.example.Main", user: "10" }))
      .toEqual({ packageName: "com.example.app", activityName: "com.example.Main", user: "10" });
    expect(readLocaleInfo({ locale: "fr-FR", hour24: true })).toEqual({ locale: "fr-FR", hour24: true });
    expect(readSystemStatus(status)).toEqual(status);
    expect(readSystemStatus({ packageName: "ai.eliza.app", roles: [] })).toEqual({ packageName: "ai.eliza.app", roles: [] });
    for (const answer of ["held", "not-held", "not-offered", "unavailable"]) {
      expect(readRoleReport({ role: "dialer", answer })).toEqual({ role: "dialer", answer });
    }
    expect(readSystemFacts({ wifiEnabled: true, batteryPercent: 88, charging: false }))
      .toEqual({ wifiEnabled: true, charging: false, batteryPercent: 88 });
    expect(readSystemFacts({})).toEqual({});
    expect(readSystemFacts({ interruptionFilter: "priority", batteryPercent: 0 }))
      .toEqual({ interruptionFilter: "priority", batteryPercent: 0 });
    expect(readSettingsHandoff({ outcome: "Opened", page: "display", specific: true }))
      .toEqual({ outcome: "Opened", page: "display", specific: true });
    expect(readSettingsHandoff({ outcome: "Refused", page: "home", specific: false }))
      .toEqual({ outcome: "Refused", page: "home", specific: false });
    for (const shade of ["opened", "standalone", "permission-missing", "unsupported", "not-in-front"]) {
      expect(readShadeHandoff({ outcome: "Opened", status: shade })).toEqual({ outcome: "Opened", status: shade });
    }
    expect(readResetReview({ notice: "NativeCancelled", message: "Nothing was reset." }))
      .toEqual({ notice: "NativeCancelled", message: "Nothing was reset." });
    expect(readResetReview({ notice: "ShellUnavailable", message: "" }))
      .toEqual({ notice: "ShellUnavailable", message: "" });
  });

  it("refuses respelled, padded, blank, invisible or coerced words", () => {
    for (const word of ["", " ", " dialer", "dialer ", "Dialer", "DIALER", "dial\u200ber", "dialer\u202e", 1, null, ["dialer"]]) {
      expect(roleWord(word)).toBeUndefined();
    }
    for (const word of ["", " display", "Display", "default_apps", "dis\u200bplay", "home", "write-settings"]) {
      expect(pageWord(word)).toBeUndefined();
    }
    for (const word of ["", " ", " fr-FR", "fr-FR ", "fr_FR", "fr FR", "f", "fr-", "-FR", "fr\u200b-FR", 42, null]) {
      expect(localeWord(word)).toBeUndefined();
    }
    for (const word of ["", " ", " ai.eliza.app", "ai.eliza.app ", "ai eliza", "ai\u200b.eliza.app", 1, null]) {
      expect(namingWord(word)).toBeUndefined();
    }
    for (const word of ["", " 10", "10 ", "+10", "-1", "1.0", "user10", 10, null]) {
      expect(userWord(word)).toBeUndefined();
    }
    for (const word of [-1, 101, 88.5, Number.NaN, Number.POSITIVE_INFINITY, "88", null]) {
      expect(batteryWord(word)).toBeUndefined();
    }
  });

  it("refuses launch targets and replies that name nothing or disagree with themselves", () => {
    for (const target of [
      { packageName: "" }, { packageName: " com.example.app" }, { packageName: "com.example.app", activityName: "" },
      { packageName: "com.example.app", activityName: " com.example.Main" },
      { packageName: "com.example.app", user: "" }, { packageName: "com.example.app", user: " 10" },
      { activityName: "com.example.Main" }, ["com.example.app"], null,
    ]) expect(readLaunchTarget(target)).toBeUndefined();
    for (const info of [
      { locale: "", hour24: true }, { locale: " fr-FR", hour24: true }, { locale: "fr_FR", hour24: true },
      { locale: "fr-FR", hour24: "true" }, { locale: "fr-FR" }, ["fr-FR", true],
    ]) expect(readLocaleInfo(info)).toBeUndefined();
    const row = status.roles[0];
    for (const bad of [
      { packageName: "", roles: [] },
      { packageName: "ai.eliza.app", roles: [{ ...row, role: "Dialer" }] },
      { packageName: "ai.eliza.app", roles: [{ ...row, held: "true" }] },
      { packageName: "ai.eliza.app", roles: [{ ...row, holders: [""] }] },
      { packageName: "ai.eliza.app", roles: [{ ...row, holders: ["ai.eliza.app", "ai.eliza.app"] }] },
      { packageName: "ai.eliza.app", roles: [row, { ...row, held: false }] },
      { packageName: "ai.eliza.app", roles: [row, row] },
    ]) expect(readSystemStatus(bad)).toBeUndefined();
    for (const report of [
      { role: "dialer", answer: "Held" }, { role: "dialer", answer: " held" },
      { role: " dialer", answer: "held" }, { role: "dialer" },
    ]) expect(readRoleReport(report)).toBeUndefined();
    for (const facts of [
      { wifiEnabled: "true" }, { charging: 1 }, { interruptionFilter: "Priority" },
      { interruptionFilter: " priority" }, { batteryPercent: -1 }, { batteryPercent: 101 },
      { batteryPercent: 88.5 }, { batteryPercent: "88" },
    ]) expect(readSystemFacts(facts)).toBeUndefined();
    for (const handoff of [
      { outcome: "", page: "display", specific: true },
      { outcome: "Opened", page: "Display", specific: true },
      { outcome: "Opened", page: "display", specific: "true" },
    ]) expect(readSettingsHandoff(handoff)).toBeUndefined();
    for (const shade of [
      { outcome: "Opened", status: "Opened" }, { outcome: "Opened", status: " opened" },
      { outcome: " Opened", status: "opened" },
    ]) expect(readShadeHandoff(shade)).toBeUndefined();
    for (const review of [
      { notice: "", message: "Nothing was reset." },
      { notice: " NativeCancelled", message: "Nothing was reset." },
      { notice: "NativeCancelled", message: " " },
      { notice: "NativeCancelled", message: "Nothing\u200b was reset." },
      { notice: "NativeCancelled", message: 1 },
    ]) expect(readResetReview(review)).toBeUndefined();
  });

  it("reads each field once, so arrays and flipping getters cannot split the verdict", () => {
    expect(readSystemStatus(Object.assign([], status))).toBeUndefined();
    expect(readLocaleInfo(Object.assign([], { locale: "fr-FR", hour24: true }))).toBeUndefined();
    let reads = 0;
    const flipping = { hour24: true };
    Object.defineProperty(flipping, "locale", { enumerable: true, get: () => (++reads === 1 ? "fr-FR" : "") });
    expect(readLocaleInfo(flipping)).toBeUndefined();
    let roleReads = 0;
    const flippingRow = { androidRole: "android.app.role.DIALER", held: true, available: true, holders: [] };
    Object.defineProperty(flippingRow, "role", { enumerable: true, get: () => (++roleReads === 1 ? "dialer" : "home") });
    expect(readSystemStatus({ packageName: "ai.eliza.app", roles: [flippingRow] })).toBeUndefined();
  });
});
