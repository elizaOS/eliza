import { describe, expect, it } from "vitest";
import { plainStoreTs } from "../../gen/store-ts.ts";

const generated = (extra: string) => [
  `export type Event = { type: "reset" };`,
  `export interface State { total: number }`,
  `export const initial: State = { total: 0 };`,
  `export function step(current: State, event: Event): State { return current; }`,
  extra,
].join("\n");

describe("plain store reserved names", () => {
  it("refuses a definition named like the store's own freeze helper", () => {
    expect(() => plainStoreTs("ledger", "spec/ledger.md", generated(`export function freeze(value: number): number { return value; }`)))
      .toThrow("`freeze` is a name of the generated plain store");
  });
  it("still writes the store for an ordinary definition", () => {
    expect(plainStoreTs("ledger", "spec/ledger.md", generated(`export function thaw(value: number): number { return value; }`)))
      .toContain("export function createMachine");
  });
});
