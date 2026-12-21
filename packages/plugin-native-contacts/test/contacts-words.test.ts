// spec/nativeContacts/index.md, "Story: Read or add contacts only within my device permissions"; spec/nativeContacts/index.md, "A contacts read needs a read grant and a write needs a write grant"
import { describe, expect, it } from "vitest";
import {
  booleanWord,
  descriptiveWord,
  NO_CONTACTS_AUTHORITY,
  readAddressBookPage,
  readContactDraft,
  readContactPageAsk,
  readContactsStatus,
  typeWord,
} from "../src/contacts-words.vibe";

const INVISIBLE = "\u200b";
const BIDI = "\u202e";

const draft = (overrides: Record<string, unknown> = {}) => ({
  displayName: "Grace Hopper",
  phoneNumbers: [{ number: "+14155550199", type: "mobile" }],
  emailAddresses: [{ address: "grace@example.com", type: "work" }],
  ...overrides,
});

describe("native contacts words", () => {
  it("reads every shipped status shape through the one reader", () => {
    expect(readContactsStatus({ available: true, readable: true, writable: true }))
      .toEqual({ available: true, readable: true, writable: true });
    expect(readContactsStatus({ available: true, readable: true, writable: false }))
      .toEqual({ available: true, readable: true, writable: false });
    expect(readContactsStatus({ available: true, readable: false, writable: false }))
      .toEqual({ available: true, readable: false, writable: false });
    expect(readContactsStatus({ available: false, readable: false, writable: false }))
      .toEqual(NO_CONTACTS_AUTHORITY);
  });

  it("granting words are exact booleans only and never folded", () => {
    expect(booleanWord(true)).toBe(true);
    expect(booleanWord(false)).toBe(false);
    for (const word of ["false", "true", "granted", 1, 0, null, undefined, {}, []]) {
      expect(booleanWord(word)).toBeUndefined();
    }
    expect(readContactsStatus({ available: "false", readable: "false", writable: "false" })).toBeUndefined();
    expect(readContactsStatus({ available: true, readable: "true", writable: false })).toBeUndefined();
    expect(readContactsStatus({ available: true, readable: true })).toBeUndefined();
    // A status claiming grants it cannot hold names no authority.
    expect(readContactsStatus({ available: false, readable: true, writable: false })).toBeUndefined();
    expect(readContactsStatus({ available: true, readable: false, writable: true })).toBeUndefined();
    for (const status of [null, undefined, "available", 1, []]) {
      expect(readContactsStatus(status)).toBeUndefined();
    }
  });

  it("reads the shipped page asks and carries query, cursor, and kind exactly", () => {
    expect(readContactPageAsk({ query: "", limit: 1 })).toEqual({ query: "", limit: 1 });
    expect(readContactPageAsk({ query: "", limit: 10 })).toEqual({ query: "", limit: 10 });
    expect(readContactPageAsk({ query: "Ada" })).toEqual({ query: "Ada" });
    expect(readContactPageAsk({ query: " Ada ", limit: 2, cursor: "v1.1.101.%20Ada%20", kind: "AutomaticRead" }))
      .toEqual({ query: " Ada ", limit: 2, cursor: "v1.1.101.%20Ada%20", kind: "AutomaticRead" });
  });

  it("refuses a malformed ask instead of listing first", () => {
    for (const ask of [null, undefined, "Ada", [], { limit: 10 }, { query: 1 },
      { query: `Ada${INVISIBLE}` }, { query: `Ada${BIDI}` },
      { query: "", limit: "10" }, { query: "", limit: 0 }, { query: "", limit: -1 },
      { query: "", limit: 1.5 }, { query: "", limit: Number.NaN },
      { query: "", limit: Number.POSITIVE_INFINITY }, { query: "", cursor: "" },
      { query: "", cursor: "  " }, { query: "", cursor: 101 },
      { query: "", cursor: `v1.1.101.${INVISIBLE}` }]) {
      expect(readContactPageAsk(ask)).toBeUndefined();
    }
  });

  it("reads the shipped page shape and refuses a malformed page", () => {
    const row = { id: "101", name: "Ada Lovelace" };
    expect(readAddressBookPage({ contacts: [row], next: "v1.1.101." }))
      .toEqual({ contacts: [row], next: "v1.1.101." });
    expect(readAddressBookPage({ contacts: [], next: null })).toEqual({ contacts: [], next: null });
    for (const page of [null, undefined, [], {}, { contacts: [row] },
      { contacts: "Ada", next: null }, { contacts: [], next: "" },
      { contacts: [], next: 101 }, { contacts: [], next: `v1${INVISIBLE}` }]) {
      expect(readAddressBookPage(page)).toBeUndefined();
    }
  });

  it("reads the shipped draft and folds only descriptive type words", () => {
    expect(readContactDraft(draft())).toEqual(draft());
    expect(readContactDraft(draft({
      displayName: "  Grace Hopper  ",
      givenName: " Grace ",
      familyName: "Hopper",
      notes: "line one\nline two\tindented",
      phoneNumbers: [{ number: " +14155550199 ", type: " Mobile " }],
      emailAddresses: [{ address: " grace@example.com ", type: "WORK" }],
    }))).toEqual({
      displayName: "Grace Hopper",
      givenName: "Grace",
      familyName: "Hopper",
      notes: "line one\nline two\tindented",
      phoneNumbers: [{ number: "+14155550199", type: "mobile" }],
      emailAddresses: [{ address: "grace@example.com", type: "work" }],
    });
    // Structured name with an empty display name, and a custom label
    // keeping its own spelling, both read as shipped.
    expect(readContactDraft(draft({ displayName: "", givenName: "Grace" }))?.displayName).toBe("");
    expect(typeWord("custom:Team Line", ["mobile"])).toBe("custom:Team Line");
    expect(typeWord(" Custom: Team Line ", ["mobile"])).toBe("custom:Team Line");
    expect(readContactDraft(draft({
      displayName: "", phoneNumbers: [], emailAddresses: [], notes: "met at the pier",
    }))).toBeDefined();
  });

  it("refuses a malformed or empty draft instead of handing it over", () => {
    for (const bad of [null, undefined, "Grace", [], {},
      draft({ displayName: 1 }),
      draft({ displayName: `Grace${INVISIBLE}` }),
      draft({ givenName: null }),
      draft({ notes: `note${BIDI}` }),
      draft({ notes: "note\u0007" }),
      draft({ phoneNumbers: null }),
      draft({ phoneNumbers: [{ number: "", type: "mobile" }] }),
      draft({ phoneNumbers: [{ number: "  ", type: "mobile" }] }),
      draft({ phoneNumbers: [{ number: `+1${INVISIBLE}415`, type: "mobile" }] }),
      draft({ phoneNumbers: [{ number: "+14155550199", type: "carrier-pigeon" }] }),
      draft({ phoneNumbers: [{ number: "+14155550199", type: "custom:" }] }),
      draft({ phoneNumbers: [{ number: "+14155550199" }] }),
      draft({ emailAddresses: [{ address: "", type: "work" }] }),
      draft({ emailAddresses: [{ address: "grace@example.com", type: "fax_work" }] }),
      draft({ displayName: "", phoneNumbers: [], emailAddresses: [] }),
      draft({ displayName: " ", phoneNumbers: [], emailAddresses: [], notes: " " }),
    ]) {
      expect(readContactDraft(bad)).toBeUndefined();
    }
  });

  it("descriptive words trim, refuse invisible input, and are never coerced", () => {
    expect(descriptiveWord(" Ada ")).toBe("Ada");
    expect(descriptiveWord("", true)).toBe("");
    expect(descriptiveWord("")).toBeUndefined();
    for (const word of [1, null, undefined, {}, `Ada${INVISIBLE}`, "Ada\u0000"]) {
      expect(descriptiveWord(word)).toBeUndefined();
    }
  });

  it("reads each field exactly once, so a flipping getter cannot split the verdict", () => {
    let reads = 0;
    const status = {
      available: true,
      get readable() { reads += 1; return reads === 1 ? true : "false"; },
      writable: false,
    };
    expect(readContactsStatus(status)).toEqual({ available: true, readable: true, writable: false });
    expect(reads).toBe(1);

    let limitReads = 0;
    const ask = {
      query: "",
      get limit() { limitReads += 1; return limitReads === 1 ? 10 : "10"; },
    };
    expect(readContactPageAsk(ask)).toEqual({ query: "", limit: 10 });
    expect(limitReads).toBe(1);
  });
});
