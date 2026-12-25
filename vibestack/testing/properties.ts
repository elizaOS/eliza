import { expect, it } from "@effect/vitest";
import { Arbitrary, Cause, Effect, Equal, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { profile, type TestProfile } from "./profile.ts";

export function propertyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim().toLowerCase().replace(/[\s_-]+/g, "")
}

export function propertyMode(value: string | undefined): TestProfile {
  return value !== undefined && propertyText(value) === "nightly" ? "nightly" : "normal"
}

export function propertyNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined
  const plain = typeof value === "string" ? value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim().replace(/_/g, "") : value
  if (typeof plain === "string" && !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(plain)) return undefined
  const number = Number(plain)
  return Number.isFinite(number) ? number : undefined
}

const mode: TestProfile = propertyMode((import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE);

export const fuzz = profile(mode);

export type Source<A> = Schema.Schema<A> | Arbitrary.Arbitrary<A>;

export const holds = <A>(source: Source<A>, property: (value: A) => boolean, options?: Arbitrary.CheckOptions) => {
  const used = { ...fuzz, ...options };
  const seed = propertyNumber(used.seed);
  used.seed = seed !== undefined && Number.isSafeInteger(seed) ? seed : fuzz.seed;
  const numRuns = propertyNumber(used.numRuns);
  if (numRuns !== undefined && Number.isSafeInteger(numRuns) && numRuns > 0) used.numRuns = numRuns; else delete used.numRuns;
  return Arbitrary.checkEffect(
    Arbitrary.isArbitrary(source) ? source : Arbitrary.schema(source),
    (value) => {
      try {
        return Effect.succeed(property(value));
      } catch (error) {
        return Effect.fail(Cause.die(error));
      }
    },
    used,
  ).pipe(Effect.flatMap((result) => {
    const failure = Arbitrary.formatCheckFailure(result);
    if (failure === undefined) return Effect.void;
    const file = expect.getState().testPath;
    const replay = `const path = require("node:path"); const cli = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs"); const run = require("node:child_process").spawnSync(process.execPath, [cli, ...${JSON.stringify(["run", ...file ? [file] : [], "--mode", mode === "nightly" ? "nightly" : "test"])}], { stdio: "inherit" }); if (run.error) throw run.error; process.exit(run.status ?? 1);`;
    const command = `node -e "eval(Buffer.from('${Base64.encode(replay)}','base64').toString())"`;
    return Effect.die(new Error(`${failure}\nSeed: ${used.seed}\nRerun: ${command}`));
  }));
};

/** Decoding what was encoded gives the value back. */
export function roundTrips<A, I>(schema: Schema.Codec<A, I>) {
  const same = Schema.toEquivalence(schema), encode = Schema.encodeSync(schema), decode = Schema.decodeUnknownSync(schema);
  return (value: A) => same(decode(encode(value)), value);
}

/** Encoding is stable: a value that went through its encoding and back encodes as it did before. */
export function encodesStably<A, I>(schema: Schema.Codec<A, I>) {
  const encode = Schema.encodeSync(schema), decode = Schema.decodeUnknownSync(schema);
  return (value: A) => { const once = encode(value); return Equal.equals(encode(decode(once)), once); };
}

/** Applying `f` twice is applying it once. */
export const idempotent = <A>(f: (input: A) => A) => (input: A) => { const once = f(input); return Equal.equals(f(once), once); };

/** `f` gives equal outputs for the same input. */
export const deterministic = <A, B>(f: (input: A) => B) => (input: A) => Equal.equals(f(input), f(input));

/** `rule` holds of every input and what `f` makes of it. */
export const invariant = <A, B>(f: (input: A) => B, rule: (input: A, output: B) => boolean) => (input: A) => rule(input, f(input));

/** `back` undoes `f`. */
export const inverse = <A, B>(f: (input: A) => B, back: (output: B) => A) => (input: A) => Equal.equals(back(f(input)), input);

/** What a `*.contract.ts` module says of one function: its inputs and the properties that must hold of it. */
export interface Contract<A, B> {
  input: Source<A>;
  run: (input: A) => B;
  deterministic?: boolean;
  /** Only where `run` returns what it takes. */
  idempotent?: boolean;
  invariant?: (input: A, output: B) => boolean;
  inverse?: (output: B) => A;
}

const CONTRACT = "~vibestack/testing/Contract";
export const contract = <A, B>(declared: Contract<A, B>) => ({ ...declared, [CONTRACT]: true }) as Contract<A, B>;
export const isContract = (u: unknown): u is Contract<any, any> => typeof u === "object" && u !== null && Object.keys(u).some((key) => propertyText(key) === propertyText(CONTRACT));

/** The properties `c` declares, by name: generate.ts writes one `contractTest` for each. */
export const declared = <A, B>(c: Contract<A, B>): Record<string, ((input: A) => boolean) | undefined> => ({
  deterministic: c.deterministic ? deterministic(c.run) : undefined,
  idempotent: c.idempotent ? idempotent(c.run as unknown as (input: A) => A) : undefined,
  invariant: c.invariant && invariant(c.run, c.invariant),
  inverse: c.inverse && inverse(c.run, c.inverse),
});

export function contractTest<A, B>(name: string, c: Contract<A, B>, property: string) {
  const plain = propertyText(property);
  it.effect(`${name} is ${plain}`, () => holds(c.input, declared(c)[plain] ?? (() => { throw new Error(`${name} declares no ${plain} property`); })));
}

export function schemaTests<A, I>(name: string, schema: Schema.Codec<A, I>) {
  const arbitrary = Arbitrary.schema(schema);
  it.effect(`${name}: decoding what was encoded gives the value back`, () => holds(arbitrary, roundTrips(schema)));
  it.effect(`${name}: encoding is stable`, () => holds(arbitrary, encodesStably(schema)));
}
