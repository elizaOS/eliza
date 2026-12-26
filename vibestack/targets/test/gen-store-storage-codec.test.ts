import { expect, test } from "vitest";
import { plainStoreTs } from "../../gen/store-ts.ts";

// A generated module whose state holds a string-keyed map carries the versioned storage
// codec (gen/typescript.ts); one whose state does not, does not.
const moduleWith = (codec: boolean) => `// GENERATED from spec/ledger.md by vibestack/spec.ts. Do not edit.
export interface Ledger { balances: Record<string, number> }
export type Event = { type: "credit"; account: string };
export const initial: Ledger = { balances: Object.create(null) as Record<string, number> };
export function enabled(current: Ledger, event: Event): boolean { return event.account.length > 0; }
export function step(current: Ledger, event: Event): Ledger { return current; }
export function parseEvent(x: unknown): Event | undefined { return undefined; }
export function parseState(x: unknown): Ledger | undefined { return undefined; }
${codec ? `export function parseStoredState(x: unknown): Ledger | undefined { return undefined; }
export function encodeStoredState(current: Ledger): string { return ""; }
` : ""}`;

test("a plain stored machine keeps a string-keyed-map state in the versioned storage format", () => {
  const store = plainStoreTs("ledger", "spec/ledger.md", moduleWith(true));
  // Reads what the Effect faces write, and a state stored by Vibestack 0.3.4 and earlier.
  expect(store).toContain("const storedState = M.parseStoredState(parsed);");
  expect(store).toContain("const raw = M.encodeStoredState(nextState);");
  expect(store).not.toContain("return decodeState(parsed);");
});

test("a plain stored machine without the storage codec keeps the bare JSON state", () => {
  const store = plainStoreTs("ledger", "spec/ledger.md", moduleWith(false));
  expect(store).toContain("return decodeState(parsed);");
  expect(store).toContain("const raw = JSON.stringify(nextState);");
  expect(store).not.toContain("parseStoredState");
});

test("a plain stored machine refuses half a storage codec at generation time", () => {
  const parseOnly = moduleWith(true).replace('export function encodeStoredState(current: Ledger): string { return ""; }\n', "");
  const encodeOnly = moduleWith(true).replace('export function parseStoredState(x: unknown): Ledger | undefined { return undefined; }\n', "");
  expect(() => plainStoreTs("ledger", "spec/ledger.md", parseOnly)).toThrow(/parseStoredState.*encodeStoredState.*pair/);
  expect(() => plainStoreTs("ledger", "spec/ledger.md", encodeOnly)).toThrow(/parseStoredState.*encodeStoredState.*pair/);
});

test("a plain stored machine refuses a storage-codec name held by a const", () => {
  const constCodec = `${moduleWith(false)}export const parseStoredState: number = 0;\n`;
  expect(() => plainStoreTs("ledger", "spec/ledger.md", constCodec)).toThrow(/parseStoredState.*const/);
});
