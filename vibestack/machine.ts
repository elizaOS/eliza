// What the generated machines of a package share when its program runs: proof that an event was accepted, the
// receipts filed from one, and who sent an event. Generation copies it into each package's gen/ as _machine.ts
// (units.ts), which the package's adapters and its own code import from that gen/ alone, so a proof or a sender belongs
// to the package that made it. Each is a type keyed by a symbol this module declares and does not export, so no other
// module can write one down: a proof comes from `prove`, which generated code alone imports; a receipt from
// `fileReceipt` or `fileDebt`; a sender from `authenticated`, which the host's sign-in alone imports (eslint.ts holds
// the imports to that). The symbols exist only as types, so nothing here adds a field to a state.
declare const accepted: unique symbol;
declare const filed: unique symbol;
declare const signedIn: unique symbol;

/** An event of a machine: a transition's name and what it carries. */
interface Sent { readonly type: string }

/** Evidence that the machine `Spec` accepted the event `E`: its guard allowed it and its transition ran. */
export interface Accepted<Spec extends string, E extends Sent> {
  readonly [accepted]: { readonly spec: Spec; readonly event: E };
}

/**
 * What `send` and `apply` return: the state the event led to, which is also the proof that it was accepted. A state
 * that is a number, a boolean or a string cannot carry one, and comes back as it is.
 */
export type Proven<S, Spec extends string, E extends Sent> = S extends object ? S & Accepted<Spec, E> : S;

/**
 * That the effect `Effect` happened. `Step` is the transition of `Spec` whose accepted event it is filed for, with
 * that event; or null, with no event, for an effect the spec does not model, which is a debt and says so.
 */
export interface Receipt<Spec extends string, Effect extends string, Step extends string | null> {
  readonly spec: Spec;
  readonly effect: Effect;
  readonly step: Step;
  readonly event: Step extends null ? null : Sent;
  readonly [filed]: true;
}

/** Who sent an event, as the host's sign-in established it: a value of the spec's sender type that `authenticated` returned. */
export type Sender<By> = By & { readonly [signedIn]: true };

const proofs = new WeakMap<object, { readonly spec: string; readonly event: Sent }>();

/**
 * For generated code alone: records that `event` led `spec` to `state`, and returns the state as that proof. The state
 * is not changed or copied, unless another event already led to the same object, as a transition that returns its
 * state unchanged does; then the proof is a copy of it, so that the earlier proof keeps its own event.
 * @throws {never}
 */
export function prove<S, Spec extends string, E extends Sent>(spec: Spec, state: S, event: E): Proven<S, Spec, E> {
  if (typeof state !== "object" || state === null) return state as Proven<S, Spec, E>;
  const proven: object = !proofs.has(state) ? state : Array.isArray(state) ? [...state] : { ...state };
  proofs.set(proven, { spec, event });
  return proven as Proven<S, Spec, E>;
}

/**
 * The receipt of `effect` for the event `proof` was accepted with. Its type names that event's transition, so a
 * receipt for one step cannot be filed from the proof of another, nor from another machine's. A value that `send` or
 * `apply` did not return, which only a cast or a copy of a proof can pass off as one, is a defect.
 * @throws {never}
 */
export function fileReceipt<Spec extends string, Effect extends string, E extends Sent>(spec: Spec, effect: Effect, proof: Accepted<Spec, E>): Receipt<Spec, Effect, E["type"]> {
  const found = proofs.get(proof);
  if (found?.spec !== spec) throw new TypeError(`a receipt for ${effect} of ${spec} needs what send or apply returned for the accepted event, unchanged`);
  return { spec, effect, step: found.event.type, event: found.event } as Receipt<Spec, Effect, E["type"]>;
}

/**
 * The receipt of an effect the spec does not model: no transition stands behind it, and its type says so.
 * @throws {never}
 */
export function fileDebt<Spec extends string, Effect extends string>(spec: Spec, effect: Effect): Receipt<Spec, Effect, null> {
  return { spec, effect, step: null, event: null } as Receipt<Spec, Effect, null>;
}

/**
 * For the host's sign-in alone, in a `*.auth.ts` or `*.auth.vibe` module: `by` is who the program established the
 * caller to be, from a session, a token or the service an event came through, never from what the caller sent.
 * @throws {never}
 */
export function authenticated<const By>(by: By): Sender<By> {
  return by as Sender<By>;
}
