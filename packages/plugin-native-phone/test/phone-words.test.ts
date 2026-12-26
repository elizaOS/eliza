// spec/nativePhone/index.md, "Story: Check calls and use the dialer without mistaking a handoff for a call"; spec/nativePhone/index.md, "Opening the dialer and placing a call require different authority"
import { describe, expect, it } from "vitest";
import { phoneAuthorityFromStatus } from "../src/index.vibe";
import {
  booleanWord,
  defaultDialerWord,
  grantWord,
  NO_PHONE_AUTHORITY,
  numberWord,
  optionWord,
  readPhoneAuthority,
  readRecentCallsAsk,
} from "../src/phone-words.vibe";

const status = (overrides: Record<string, unknown> = {}) => ({
  version: 2,
  voiceCapable: true,
  smsCapable: true,
  permissions: { contacts: "granted", phoneState: "granted", sms: "granted", sendSms: "granted", callLog: "granted" },
  sendMode: "direct",
  mmsSend: false,
  roles: {
    dialer: { available: true, held: true, eligible: true },
    sms: { available: true, held: false, eligible: true },
  },
  defaultDialer: "com.android.dialer",
  defaultSms: "com.android.messaging",
  subscriptions: null,
  defaultSmsSubscriptionId: null,
  ...overrides,
});

const FULL = {
  supported: true,
  dialerAvailable: true,
  telecomAvailable: true,
  callGrant: true,
  historyGrant: true,
  owner: true,
};

describe("native phone words", () => {
  it("reads every shipped status shape through the one reader", () => {
    expect(readPhoneAuthority(status())).toEqual(FULL);
    expect(phoneAuthorityFromStatus(status() as never)).toEqual(FULL);
    // Dialer handoff without Telecom or grants (shipped test shape).
    expect(readPhoneAuthority(status({
      roles: { dialer: { available: true, held: false, eligible: true }, sms: { available: true, held: false, eligible: true } },
      permissions: { contacts: "granted", phoneState: "denied", sms: "granted", sendSms: "granted", callLog: "denied" },
    }), { owner: false })).toEqual({
      supported: true, dialerAvailable: true, telecomAvailable: false,
      callGrant: false, historyGrant: false, owner: false,
    });
    // No dialer role available, but a named default dialer still names one.
    expect(readPhoneAuthority(status({
      roles: { dialer: { available: false, held: false, eligible: false }, sms: { available: true, held: false, eligible: true } },
    }))?.dialerAvailable).toBe(true);
    // Neither role nor default dialer: no dialer, no telecom.
    expect(readPhoneAuthority(status({
      roles: { dialer: { available: false, held: false, eligible: false }, sms: { available: true, held: false, eligible: true } },
      defaultDialer: null,
    }))).toEqual({ ...FULL, dialerAvailable: false, telecomAvailable: false });
    // Voice incapable, callLog permission absent (shipped optional shape).
    expect(readPhoneAuthority(status({
      voiceCapable: false,
      permissions: { contacts: "prompt", phoneState: "prompt-with-rationale", sms: "denied", sendSms: "denied" },
    }))).toEqual({ ...FULL, supported: false, telecomAvailable: false, callGrant: false, historyGrant: false });
    // Boolean options stand in for status words, both ways.
    expect(readPhoneAuthority(status(), { owner: false, callGrant: false, telecomAvailable: false }))
      .toEqual({ ...FULL, owner: false, callGrant: false, telecomAvailable: false });
    expect(readPhoneAuthority(status({
      voiceCapable: false,
      permissions: { phoneState: "denied", callLog: "denied" },
    }), { owner: true, callGrant: true, telecomAvailable: true }))
      .toEqual({ ...FULL, supported: false, historyGrant: false });
  });

  it("granting words are exact-literal only and never folded", () => {
    expect(booleanWord(true)).toBe(true);
    expect(booleanWord(false)).toBe(false);
    for (const word of ["false", "true", 1, 0, null, undefined, {}, []]) {
      expect(booleanWord(word)).toBeUndefined();
    }
    expect(grantWord("granted")).toBe(true);
    for (const word of ["Granted", "GRANTED", " granted ", "granted ", "denied", "prompt", "prompt-with-rationale", true, 1, null, undefined]) {
      expect(grantWord(word)).toBe(false);
    }
    expect(optionWord(undefined, true)).toBe(true);
    expect(optionWord(undefined, false)).toBe(false);
    expect(optionWord(true, false)).toBe(true);
    expect(optionWord(false, true)).toBe(false);
    for (const word of ["false", "true", 1, 0, null, {}]) {
      expect(optionWord(word, true)).toBe(false);
    }
    // Respelled permissions grant nothing through the wired reader.
    expect(readPhoneAuthority(status({
      permissions: { phoneState: "Granted", callLog: " granted " },
    }))).toEqual({ ...FULL, callGrant: false, historyGrant: false });
    // A present non-boolean option grants nothing and does not fall back.
    expect(readPhoneAuthority(status(), { owner: "false", callGrant: "false", telecomAvailable: "false" }))
      .toEqual({ ...FULL, owner: false, callGrant: false, telecomAvailable: false });
    expect(readPhoneAuthority(status(), { owner: null, callGrant: 1, telecomAvailable: {} }))
      .toEqual({ ...FULL, owner: false, callGrant: false, telecomAvailable: false });
  });

  it("a status that does not read as delivered names no authority", () => {
    for (const bad of [null, undefined, "status", 42, true]) {
      expect(readPhoneAuthority(bad)).toBeUndefined();
      expect(phoneAuthorityFromStatus(bad as never)).toEqual(NO_PHONE_AUTHORITY);
    }
    expect(readPhoneAuthority(status({ voiceCapable: "false" }))).toBeUndefined();
    expect(readPhoneAuthority(status({ voiceCapable: 1 }))).toBeUndefined();
    expect(readPhoneAuthority(status({ roles: null }))).toBeUndefined();
    expect(readPhoneAuthority(status({ roles: {} }))).toBeUndefined();
    expect(readPhoneAuthority(status({
      roles: { dialer: { available: "false", held: true } },
    }))).toBeUndefined();
    expect(readPhoneAuthority(status({
      roles: { dialer: { available: true, held: "false" } },
    }))).toBeUndefined();
    expect(readPhoneAuthority(status({ permissions: null }))).toBeUndefined();
    expect(readPhoneAuthority(status(), null)).toBeUndefined();
    expect(readPhoneAuthority(status(), "owner")).toBeUndefined();
    expect(phoneAuthorityFromStatus(status({ voiceCapable: "false" }) as never)).toEqual(NO_PHONE_AUTHORITY);
  });

  it("the default dialer names a dialer only as a visible package name", () => {
    expect(defaultDialerWord("com.android.dialer")).toBe("com.android.dialer");
    expect(defaultDialerWord("  com.android.dialer  ")).toBe("com.android.dialer");
    for (const word of [null, undefined, "", "   ", false, 0, {}, "com.android\u200bdialer", "com.android\u202edialer", "\u2060"]) {
      expect(defaultDialerWord(word)).toBeUndefined();
    }
    const noRole = { dialer: { available: false, held: false, eligible: false }, sms: { available: true, held: false, eligible: true } };
    for (const word of ["", "   ", false, 0, null]) {
      expect(readPhoneAuthority(status({ roles: noRole, defaultDialer: word }))?.dialerAvailable).toBe(false);
    }
  });

  it("the number word is trimmed, visible, and never coerced", () => {
    expect(numberWord("+14155550199")).toBe("+14155550199");
    expect(numberWord("  +1 (415) 555-0199  ")).toBe("+1 (415) 555-0199");
    expect(numberWord("5550199")).toBe("5550199");
    for (const word of ["", "   ", "\u200b", "+1415\u200b5550199", "+14155550199\u202e", "+1415\u00075550199", 4155550199, null, undefined, true, {}]) {
      expect(numberWord(word)).toBeUndefined();
    }
  });

  it("the recent-calls ask reads its limit, number filter, and cursor once", () => {
    expect(readRecentCallsAsk({}, 100)).toEqual({});
    expect(readRecentCallsAsk({ limit: 1 }, 100)).toEqual({ limit: 1 });
    expect(readRecentCallsAsk({ limit: 100 }, 100)).toEqual({ limit: 100 });
    expect(readRecentCallsAsk({ limit: 10, number: "  +14155550199  " }, 100))
      .toEqual({ limit: 10, number: "+14155550199" });
    const cursor = { page: 2 };
    expect(readRecentCallsAsk({ after: cursor }, 100)).toEqual({ after: cursor });
    for (const ask of [null, undefined, "ask", 42, { limit: 0 }, { limit: -1 }, { limit: 101 },
      { limit: 1.5 }, { limit: Number.NaN }, { limit: "10" }, { limit: null },
      { number: "" }, { number: "   " }, { number: "+1415\u200b555" }, { number: 42 }]) {
      expect(readRecentCallsAsk(ask, 100)).toBeUndefined();
    }
  });

  it("flipping getters are read exactly once and cannot split the verdict", () => {
    let voiceReads = 0;
    const flipping = status();
    Object.defineProperty(flipping, "voiceCapable", {
      get: () => (++voiceReads === 1 ? true : "false"),
    });
    expect(readPhoneAuthority(flipping)).toEqual(FULL);
    expect(voiceReads).toBe(1);

    let limitReads = 0;
    const ask: Record<string, unknown> = {};
    Object.defineProperty(ask, "limit", { get: () => (++limitReads === 1 ? 10 : 999_999) });
    expect(readRecentCallsAsk(ask, 100)).toEqual({ limit: 10 });
    expect(limitReads).toBe(1);

    let grantReads = 0;
    const permissions: Record<string, unknown> = { callLog: "granted" };
    Object.defineProperty(permissions, "phoneState", {
      get: () => (++grantReads === 1 ? "denied" : "granted"),
    });
    expect(readPhoneAuthority(status({ permissions }))?.callGrant).toBe(false);
    expect(grantReads).toBe(1);
  });

  it("prototype accessors, the platform shape, read as delivered", () => {
    class DialerRole {
      get available() { return true; }
      get held() { return true; }
    }
    class Permissions {
      get phoneState() { return "granted"; }
      get callLog() { return "granted"; }
    }
    class PlatformStatus {
      get voiceCapable() { return true; }
      get roles() { return { dialer: new DialerRole() }; }
      get permissions() { return new Permissions(); }
      get defaultDialer() { return "com.android.dialer"; }
    }
    expect(readPhoneAuthority(new PlatformStatus())).toEqual(FULL);
  });
});
