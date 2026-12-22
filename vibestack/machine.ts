// What the generated machines of a package share when its program runs: proof that an event was accepted, the
// receipts filed from one, who sent an event, the brand of a secret the program holds but cannot read, and that of a
// value a spec predicate held of. Generation
// copies it into each package's gen/ as _machine.ts (units.ts), which the package's adapters and its own code import
// from that gen/ alone, so a proof or a sender belongs to the package that made it. Each is a type with a member, private or protected, of a class this module declares and
// exports as a type at most, so no other module can write one down, and a copy by a spread does not have it (a proof's
// and a secret's are protected, since a declaration file keeps the type of none that is private): a proof comes from `prove`, which
// generated code alone imports; a receipt from `fileReceipt` or `fileDebt`; a sender from `authenticated`, which the
// host's sign-in alone imports (eslint.ts holds the imports to that). The classes exist only as types, so nothing here
// adds a field to a state.
declare class Filed { private readonly filed: true }
declare class SignedIn { private readonly signedIn: true }

/**
 * A value of the spec's secret type `Name` (a type named `Secret…`), held as a `Plain` the program cannot read: it is
 * neither that `Plain` nor compared with one, and no value becomes one but through generated code, which makes it
 * from what `parseEvent`, `parseState` or a Schema decoded. The spec's `declassify…` functions are the one way out:
 * what every value has for turning itself into text or a primitive is private here, so `card.toString()` is refused too.
 */
declare class Secret<Name extends string, Plain> {
  protected readonly secret: { readonly name: Name; readonly plain: Plain };
  private toString(): string;
  private toLocaleString(): string;
  private valueOf(): object;
}
export type { Secret };

/** What generated code reads a secret as: what it holds. Any other type is itself. */
export type Plain<T> = T extends Secret<string, infer P> ? P : T;

/** That the spec's predicate `Predicate` (`<module>.valid<Name>`) held of a value. */
declare class Holds<Predicate extends string> { protected readonly holds: Predicate }

/**
 * A value of `T` that the spec's predicate `valid<Name>` held of, as `Valid<Name>` of the generated module declares
 * it: still a `T` to code that wants one, and read-only, a list apart, so that what was checked stays as it was. No
 * value becomes one but where the generated predicate, a type guard, says yes, or its Schema decoded it.
 */
export type Checked<Predicate extends string, T> = (T extends readonly unknown[] ? T : Readonly<T>) & Holds<Predicate>;

/** An event of a machine: a transition's name and what it carries. */
interface Sent { readonly type: string }

/** Evidence that the machine `Spec` accepted the event `E`: its guard allowed it and its transition ran. */
declare class Accepted<Spec extends string, E extends Sent> { protected readonly accepted: { readonly spec: Spec; readonly event: E } }
export type { Accepted };

/**
 * What `send` and `apply` return: the state the event led to, which is also the proof that it was accepted. A state
 * that is a number, a boolean or a string cannot carry one, and comes back as it is.
 */
export type Proven<S, Spec extends string, E extends Sent> = S extends object ? S & Accepted<Spec, E> : S;

/**
 * That the effect `Effect` happened. `Step` is the transition of `Spec` whose accepted event it is filed for, with
 * that event; or null, with no event, for an effect the spec does not model, which is a debt and says so.
 */
export interface Receipt<Spec extends string, Effect extends string, Step extends string | null> extends Filed {
  readonly spec: Spec;
  readonly effect: Effect;
  readonly step: Step;
  readonly event: Step extends null ? null : Sent;
}

/** Who sent an event, as the host's sign-in established it: a value of the spec's sender type that `authenticated` returned. */
export type Sender<By> = By & SignedIn;

/**
 * The events of `E` that the sender `By` can send, by a machine's `admits` table: those whose guard's conditions on
 * the sender alone do not refuse it.
 */
export type SentBy<E extends Sent, Admits extends { readonly [Step in E["type"]]: readonly unknown[] }, By> =
  E extends unknown ? (By extends Admits[E["type"]][number] ? E : never) : never;

/** The names of the events of `E` that carry nothing but their name: what a button or a word can send as it is. */
export type Bare<E extends Sent> = E extends unknown ? ({ readonly type: E["type"] } extends E ? E["type"] : never) : never;

/**
 * An instance of a kind as its spec's Effect adapter exports it, for the kind's lowering in the program to take: the
 * instance; the Schema of the input its spec declares for it (`<Name>Input`), or undefined where it declares none;
 * as a type alone, the events of the machine it binds; and `fileReceipt` and `fileDebt` of the package that owns the
 * machine `Spec`, so that a lowering in another package files that package's receipts without its runtime.
 */
export interface Bound<Instance, Input, Event extends Sent, Spec extends string = string> {
  readonly instance: Instance;
  readonly input: Input;
  readonly event?: Event;
  receipt<Effect extends string, E extends Event>(effect: Effect, proof: Accepted<Spec, E>): Receipt<Spec, Effect, E["type"]>;
  debt<Effect extends string>(effect: Effect): Receipt<Spec, Effect, null>;
}

const proofs = new WeakMap<object, { readonly spec: string; readonly event: Sent }>();

function cloneProven(state: object): object {
  if (Array.isArray(state)) return [...state];
  if (state instanceof Map) return new Map(state);
  if (state instanceof Set) return new Set(state);
  if (state instanceof Date) return new Date(state.getTime());
  if (ArrayBuffer.isView(state)) return structuredClone(state);
  const proto: unknown = Object.getPrototypeOf(state);
  if (proto === Object.prototype || proto === null) return { ...state };
  return Object.assign(Object.create(proto as object), state) as object;
}

/**
 * For generated code alone: records that `event` led `spec` to `state`, and returns the state as that proof. The state
 * is not changed or copied, unless another event already led to the same object, as a transition that returns its
 * state unchanged does; then the proof is a copy of it, so that the earlier proof keeps its own event.
 * @throws {never}
 */
// eslint-disable-next-line no-control-regex
export function machineText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function prove<S, Spec extends string, E extends Sent>(spec: Spec, state: S, event: E): Proven<S, Spec, E> {
  if (typeof state !== "object" || state === null) return state as Proven<S, Spec, E>;
  const proven: object = !proofs.has(state) ? state : cloneProven(state);
  proofs.set(proven, { spec: machineText(spec), event: { ...event, type: machineText(event.type) } });
  return proven as Proven<S, Spec, E>;
}

/**
 * The receipt of `effect` for the event `proof` was accepted with. Its type names that event's transition, so a
 * receipt for one step cannot be filed from the proof of another, nor from another machine's. A value that `send` or
 * `apply` did not return, which only a cast can pass off as one, is a defect.
 * @throws {never}
 */
export function fileReceipt<Spec extends string, Effect extends string, E extends Sent>(spec: Spec, effect: Effect, proof: Accepted<NoInfer<Spec>, E>): Receipt<Spec, Effect, E["type"]> {
  const found = proofs.get(proof);
  const plainSpec = machineText(spec), plainEffect = machineText(effect);
  if (found?.spec !== plainSpec) throw new TypeError(`a receipt for ${plainEffect} of ${plainSpec} needs what send or apply returned for the accepted event, unchanged`);
  return { spec: plainSpec, effect: plainEffect, step: machineText(found.event.type), event: found.event } as Receipt<Spec, Effect, E["type"]>;
}

/**
 * The receipt of an effect the spec does not model: no transition stands behind it, and its type says so.
 * @throws {never}
 */
export function fileDebt<Spec extends string, Effect extends string>(spec: Spec, effect: Effect): Receipt<Spec, Effect, null> {
  return { spec: machineText(spec), effect: machineText(effect), step: null, event: null } as Receipt<Spec, Effect, null>;
}

/**
 * For the host's sign-in alone, in a `*.auth.ts` or `*.auth.vibe` module: `by` is who the program established the
 * caller to be, from a session, a token or the service an event came through, never from what the caller sent.
 * @throws {never}
 */
export function authenticated<const By>(by: By): Sender<By> {
  // No spelling canonicalisation here: `by` must already be the verified
  // identity the host established, and a decorated string must never be
  // collapsed onto a privileged sender by this cast. Receipt labels are
  // normalised in prove/fileReceipt/fileDebt, not the trust boundary.
  return by as Sender<By>;
}
