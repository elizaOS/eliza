import { expect, test } from "vitest";
import { unwrapNextState } from "../plain-properties.ts";

const stepped = { state: { count: 1 }, out: "done" };

test("unwrapNextState falls back to the stepped value when parseState throws", () => {
  const store = { parseState: () => { throw new Error("bad state"); } } as never;
  expect(unwrapNextState(store, stepped)).toBe(stepped);
});

test("unwrapNextState still unwraps a parseable state and keeps an unparseable one wrapped", () => {
  expect(unwrapNextState({ parseState: (s: unknown) => s } as never, stepped)).toEqual({ count: 1 });
  expect(unwrapNextState({ parseState: () => undefined } as never, stepped)).toBe(stepped);
  expect(unwrapNextState({ parseState: (s: unknown) => s } as never, { count: 2 })).toEqual({ count: 2 });
});
