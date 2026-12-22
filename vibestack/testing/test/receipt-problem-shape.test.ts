import { describe, expect, it } from "vitest";
import { receiptProblem } from "../../conformance.ts";

const oracle = { parseEvent: (raw: unknown) => raw } as never;
const found = { spec: "spec.md" } as never;
const event = { type: "go" } as never;

describe("receiptProblem receipt shape", () => {
  it("rejects blank fields and extra keys fileReceipt never makes", () => {
    expect(receiptProblem(oracle, found, event, true, [{ spec: "spec.md", effect: "", step: "go", event }])).toContain("not a receipt");
    expect(receiptProblem(oracle, found, event, true, [{ spec: "spec.md", effect: "send", step: " ", event }])).toContain("not a receipt");
    expect(receiptProblem(oracle, found, event, true, [{ spec: "spec.md", effect: "send", step: null, event: null, extra: 1 }])).toContain("not a receipt");
  });
  it("still accepts a well-formed receipt and debt", () => {
    expect(receiptProblem(oracle, found, event, true, [{ spec: "spec.md", effect: "send", step: "go", event }], ["send"])).toBeUndefined();
    expect(receiptProblem(oracle, found, event, false, [{ spec: "spec.md", effect: "send", step: null, event: null }])).toBeUndefined();
  });
});
