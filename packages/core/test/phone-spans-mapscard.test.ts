import { describe, expect, it } from "vitest";
import { findPhoneSpans } from "../src/security/phone-spans.vibe";

describe("phone-spans MAPSCARD validation and case handling", () => {
  it("does not exempt phone numbers hidden inside invalid or trailing-prose MAPSCARD lines", () => {
    const trailingProse = '[MAPSCARD]\n{"a":1} call +1-415-555-0199 {"b":2}\n[/MAPSCARD]';
    expect(findPhoneSpans(trailingProse).map((s) => s.value)).toContain("+1-415-555-0199");

    const brokenJson = "[MAPSCARD]\n{broken +1-415-555-0199}\n[/MAPSCARD]";
    expect(findPhoneSpans(brokenJson).map((s) => s.value)).toContain("+1-415-555-0199");
  });

  it("exempts valid JSON-object MAPSCARD coordinates regardless of marker case", () => {
    const upper = '[MAPSCARD]\n{"name":"Cafe","id":14155550199,"center":[37.7749295,122.4194155]}\n[/MAPSCARD]';
    expect(findPhoneSpans(upper)).toEqual([]);

    const lower = '[mapscard]\n{"name":"Cafe","id":14155550199,"center":[37.7749295,122.4194155]}\n[/mapscard]';
    expect(findPhoneSpans(lower)).toEqual([]);
  });
});
