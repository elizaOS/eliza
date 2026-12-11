---
name: shell
description: "Write the code around the generated core: read before writing or changing anything in `src/` or a test, in VibeLang (`.vibe`) or React (`.tsx`), and before importing `gen/<name>.effect.vibe`, building or running the application."
---

# The VibeLang shell

The shell around the generated code is
[VibeLang](https://github.com/smithersai/vibelang): `.vibe` files, TypeScript
syntax over [Effect](https://effect.website) 4, in which a function's type
says what it fails with and which services it needs. Every package depends on
the `vibelang` compiler: `types` runs `vibelang --noEmit -p .`, which checks
`.vibe`, `.ts` and `.tsx` as one program, and `gen` writes
`gen/<name>.effect.vibe` beside each `gen/<name>.ts`.

**Before writing any**, read the skill the compiler ships,
`node_modules/vibelang/skills/vibelang/SKILL.md`. The language is new: look
syntax and Effect APIs up, and compile often.

## The Effect adapter

`gen/<name>.effect.vibe` is `gen/<name>.ts` for effect code. Import it in
place of the `.ts` module: `"../gen/index.effect.vibe"`.

| It exports | Which is |
|---|---|
| every type of `gen/<name>.ts` | the same types |
| `Schemas` | an Effect Schema for each of those types and for `Event`, by the type's name (`Schemas.Order`), typed by it: what the generated parsers accept of such a value, for decoding, encoding and generating one. A secret's decodes into its brand and encodes into it, never into what it holds: the way a secret the person typed enters the shell (SPEC.md, "Secrets"). A check's (`Schemas.ValidGeometry`) decodes only what its predicate holds of (SPEC.md, "Checked values") |
| its constants and functions, under their own names: `initial`, `step`, `enabled`, `parseEvent`, your guards, helpers and rules | the same, declared to throw nothing, so effect code calls them bare: `canPay(order, 5)`. The compiler refuses that call (EK0403) when the function is imported from `gen/<name>.ts` |

and for a state machine, with `[, by]`, `NotASender` and `decodeSender` only
when the spec has a sender:

| It exports | Which is |
|---|---|
| `error Rejected { event, state[, by] }` | the rules do not allow this event in this state |
| `error NotAnEvent { input }`, `NotAState { input }`, `NotASender { input }` | an untrusted value that is not one |
| `decodeEvent(input)`, `decodeState(input)`, `decodeSender(input)` | `parseEvent`, `parseState` and `parseSender`, failing where they return `undefined` |
| `apply(current, event[, by])` | `step`, failing with `Rejected` where `enabled` refuses instead of leaving the state unchanged. What it returns is the new state and the proof that the event was accepted, `Accepted<"<name>", typeof event>` |
| `service Machine` | the state and the one way to change it: `get()`, the state as it is kept now; `send(event[, by])`, which applies the event to the state as it is kept when it is sent, so a `Rejected` carries that state, and returns what `apply` does; `receive(input[, by])` for an untrusted event (`decodeEvent`, then `send`); and `changes`, a `Stream` of the state the Machine was made with or last led to, then of each one an event sent to it leads to |
| `machine(start = initial)` | a `Layer` that provides `Machine` in memory, applying one event at a time; `start` may be a state `decodeState` returned |
| `machineOver(load, keep)` | an effect that makes a `Machine` over a state kept elsewhere: each event is applied to what `load` reads when it is sent, never to a copy, and the state it leads to goes to `keep` before `send` returns. It fails as the first `load` does; where a later `load` fails or `keep` dies, `send` dies and the state stays. A shell that keeps the state elsewhere, such as a file, supplies only how to `load` and `keep` it |
| `stored(key, start = initial)` | a `Layer` that provides `Machine` kept as JSON under `key` in Effect's `KeyValueStore` (`effect/persistence/KeyValueStore`): each event is applied to what is stored when it is sent, through `decodeState`, or to `start` where nothing is, so a page, tab or program over the same store steps from what another stored and never writes over it; what is stored and is not a state fails the layer with `NotAState`, or makes a later `send` die, and is never written over; each new state is stored before `send` returns, and `send` dies where the store refuses it |

Where transitions return `{ state, out }`, `apply`, `send` and `receive`
return that record; `get` and `changes` give the state.

`by` is a `Sender<…>` from the package's `gen/_machine.ts`, which only
`authenticated` returns, and, where the spec's senders are a plain sum, one
the event's guard can admit: the adapter exports `admits`, who each
transition's guard does not refuse on the sender alone, and
`send({ type: "hold" }, by)` takes only a `Sender` of those. Call it in one
module of the package, named `*.auth.vibe` or `*.auth.ts`, that says how the
program knows who is asking: a session, a token, the service an event came
through. A sender never comes from what the caller sent, and `decodeSender`
returns no `Sender`: it reads the one a stored log recorded. Import `Sender`,
`authenticated`, `fileReceipt` and `fileDebt` from the package's own
`gen/_machine.ts` by relative path (`../gen/_machine.ts`), never from another
package's. `vibestack/examples/order/src/sign-in.auth.vibe` is the smallest
such module. A secret the outside world takes
whole, a key for a header or a signer, leaves the same way through a
`declassifyTo<Sink>` function of the spec, called only in a module named
`*.egress.vibe` that hands what it returns straight to that sink
(SPEC.md, "Secrets"). What `send` returns files a receipt:
`fileReceipt("<name>", "notice", sent)`, or `fileDebt("<name>", "email")` for
an effect the spec does not model
([SPEC.md, "Proofs, receipts and senders"](../../../SPEC.md#proofs-receipts-and-senders)).
A driver whose `observeReceipts` returns what the shell filed has `traces`
compare them with the events the spec accepted, and its `options.receipts`
names the effects each accepted event of a transition must file
([SPEC.md, "Receipts in traces"](../../../SPEC.md#receipts-in-traces)).

A shell, `src/app.vibe`, and its test, `test/app.test.vibe`, on the order
example's spec. `answer` needs a `Machine`, which the caller provides;
`receive` decodes the input and applies it for the sender the caller signed in
(`src/sign-in.auth.vibe`), so the state changes only if both pass; `canSubmit` is a guard of the spec, called bare. The only comment is the
test's spec citation ([AGENTS.md, "Writing code"](../../../AGENTS.md#writing-code)):

```vibe
import type { Sender } from "../gen/_machine.ts"
import { type Role, Machine, NotAnEvent, Rejected, canSubmit } from "../gen/index.effect.vibe"

export effect function answer(input: unknown, by: Sender<Role>) {
  const orders = try Machine
  return effect {
    const order = try orders.receive(input, by)
    return canSubmit(order, by) ? "ready to submit" : order.status
  } catch (error) => match (error) {
    when NotAnEvent: "not an event";
    when Rejected: `${error.event.type} is not allowed for a ${error.state.status} order`;
  }
}
```

```vibe
// spec/index.md, "Story: Check out"
import { assert, it } from "@effect/vitest"
import { machine } from "../gen/index.effect.vibe"
import { answer } from "../src/app.vibe"
import { signedIn } from "../src/sign-in.auth.vibe"

it.effect("Check out", effect () => {
  provide machine() {
    const shopper = signedIn("Shopper")
    const said = [try answer({ type: "addItem", qty: 2 }, shopper), try answer({ type: "pay", amount: 1 }, shopper), try answer("pay", shopper)]
    try Effect.try(() => assert.deepStrictEqual(said, ["ready to submit", "pay is not allowed for a Draft order", "not an event"]))
  }
})
```

- **`machine()` forgets when the process ends; `stored(key)` keeps the state**
  in the `KeyValueStore` layer the program provides (`layerFileSystem(dir)` on
  Node, `layerStorage` in a browser, `layerMemory` in a test), shared by every
  page or program over the same key. A page another has stored past, such as a
  second tab or the page a step back restores, shows its last state until its
  next event, which is applied to what is stored; nothing locks the store
  between a send's read and its write, so two that send at the same instant
  can still lose one event. Never restate the state, or any type of the spec, as an Effect Schema: the adapter exports
  each as `Schemas.<Type>`. A shell that keeps the state any other way, on
  `machineOver` or on `apply` and the decoders, needs a driver that `check`
  compares with the spec ([SPEC.md, "Conformance"](../../../SPEC.md#conformance)):
  `check` writes one to fill in when `src/` imports `apply`.
- **Cover every case in a finite match.** Match `event.type` with literal
  patterns or match the event itself with patterns such as
  `when { type: "pay", let amount }: …`. A match without `default` must
  cover the whole finite union (`EK4701`), including variants distinguished
  by `tag`.
- **A `.vibe` file reaches the platform through Effect**, not through
  `node:*` imports, `console`, `fetch` or the DOM: an Effect service
  (`Console`, `FileSystem`, `HttpClient`, …), a `module node { … }` body in
  the file, or a thin `.ts` file beside it.
- **`//@` files stay `.ts`** ([prove skill](../prove/SKILL.md)). Effect code
  calls one through a `module` body that says what its functions throw.

## A kind's lowering

A spec that imports a kind declares instances of it, and gen checks each
against the kind's rules ([SPEC.md, "Kinds and instances"](../../../SPEC.md#kinds-and-instances)).
What an instance does in the program is written once, in
`src/kinds/<kind>.vibe`: a function that takes an instance as the adapter
exports it, a `Bound`, and returns what the program runs, a route or an
action. Type it from the instance, so that what its handler may do is what
the instance says: the event of its step alone, a sender of its own, the
proof of that step to answer with. `route()` in
`vibestack/examples/order/src/kinds/endpoint.vibe` is one:

```vibe
export function route<I extends Endpoint, In, Ev extends { readonly type: string }, Proof extends Accepted<I["machine"]["spec"], Sends<I, Ev>>, Undecoded, Refused, Needs>(
  bound: Bound<I, In, Ev>,
  decode: (input: unknown) => Ev!Undecoded,
  send: (id: string, event: Sends<I, Ev>, by: Sender<I["as"]>) => Proof!Refused!Needs,
): Route<I, Proof, Undecoded | Refused, Needs>
```

A lowering in another package than the instance's, as a framework's that
plugins use, cannot import the instance's `gen/_machine.ts` (`machine/own`).
It takes the bound by its shape and the receipts its handlers return as
what the bound's `receipt` and `debt` return, and files with them, never
with `fileReceipt` or `fileDebt` of its own package:

```vibe
type Filed<B> = B extends { receipt(...args: never[]): infer R; debt(...args: never[]): infer D } ? R | D : never
export function lower<B extends { readonly instance: Action }>(bound: B, handle: (bound: B) => readonly Filed<B>[]): Lowered
```

Code that serves every instance at once reads `instances` of
`gen/<name>.ts`, `instances.Endpoint` for the routes, never a list of its own:
a route the spec gains is then served, and one it loses is not.

## The React interface

Components are `.tsx` under `src/`, built with Vite. A component reads the
state and sends events through hooks over the `Machine` service, so what it
shows is the spec's state and what it can do is what `enabled` allows: a
control is offered exactly when its event is. It keeps in `useState` only
what the spec does not own, such as an open menu or a draft in a text box.

In a package that depends on `react`, `gen/<name>.react.ts` exports, for each
state machine, `useMachine(runtime)` and `useMachine(runtime, select, equals?)`
(plus `useMachineSelector(runtime, select, equals?)`) over a `ManagedRuntime`
that provides `Machine`. `useMachine` returns `{ state, cause, can(event[, by]), send(event[, by]) }`:
`state` is undefined until the machine has published one, and a runtime already
built gives its Machine's current state on the first render (or the selected slice
when `select` is given, re-rendering only when `equals` says it changed),
`cause` is what stopped it (such as a `stored` layer that could not read its
key), `can` and `send` are cached per runtime (`can` checks `enabled`, and
`send` resolves with the `Exit` of `Machine.send`). Offer a control exactly
when `can` holds; never hand-write a hook over `changes`.

Style with Tailwind utilities on the project's tokens, compose shadcn/ui
components before writing one, and follow the
[design skill](../design/SKILL.md).

The page is served by the package's `start` script, or `dev` when that is
not the studio, which prints the `http://localhost` address it serves at:
`check`'s `explore` stage runs it and lets Bombadil drive the page. What
must hold in every state the page reaches goes in `test/bombadil.ts`
([SPEC.md, "Exploring the page"](../../../SPEC.md#exploring-the-page)).

`pnpm dev` serves on `localhost` only. Apps include `...vibestackVite()` from
`vibestack/vite.ts` (the package's `./vite` export) in `vite.config.ts` (`vibelangHmrGuard` to preserve React Fast
Refresh on `.tsx`/`.ts`/`.json` edits outside `.vibe` imports, `designTokens`
to rebuild `generated/{tokens,theme}.css` live when `tokens.json` changes, and
`mobileHmr` for `.local` host/Capacitor CORS defaults, safe-area-padded
`<vite-error-overlay>`, wake-epoch reconnect checks, and dep pre-bundling).
Keep `viewport-fit=cover` in `index.html` and use `--safe-top` /
`--safe-bottom` / `--safe-left` / `--safe-right` (or Tailwind `*-safe-*`
spacing utilities) from `@repo/design-system`.

A module that exports a component exports nothing else, or Fast Refresh reloads
the whole page: the lint's `react-refresh/only-export-components` enforces it.
In `src/main.tsx`, render the app once and accept each `.vibe` module the
runtime is built from, as the vibestack template's entry does:
`import.meta.hot?.accept("./greeter.vibe", (saved) => …)`, written out in
full, because Vite finds the call by its text. A saved `.vibe` edit then hands
the callback the new module and the entry does not run again: build a new
runtime from it, `await ready(runtime)` from `gen/<name>.react.ts`, which
builds its layer and keeps its Machine's state for the first render, render
the same `App` the entry imported over it, which React Refresh keeps up to
date, with `flushSync`, and only then `dispose()` the old one, so HMR never
leaks Effect fibers, SSE streams or locks and no mounted component holds a
disposed runtime. A callback a later save overtook disposes its own runtime
instead. `useMachine` never shows a runtime's state before that runtime has
one: a component handed a runtime nothing readied reads `undefined` until its
machine gives a state. Readied, nothing under a loading gate unmounts and `can`
answers from the new state at once, so the app keeps what its components hold
and focus stays where it was. The machine's own state is the new layer's: it
carries over only as far as that layer keeps it, as `stored` does in the
browser's storage, and a layer that keeps nothing starts again from `initial`
on each save. Send what the page was opened with once, from
the entry on its first runtime, never from an effect that a new runtime runs
again. A module that failed to evaluate reaches the callback as `undefined`:
keep the page, since Vite has said why; one that loaded without the layer
calls `import.meta.hot.invalidate`, which reloads the page. An entry that accepts itself runs
again instead, renders the `App` it imports anew before React Refresh knows it
for the same component, and remounts it; one that accepts nothing reloads the
page. For native Capacitor
bridges: wrap `plugin.addListener(...)` + `Scope.addFinalizer(() => handle.remove())`
inside `uninterruptible`, and cache `registerPlugin` proxies on `globalThis`
(keyed with `Symbol.for(...)`) so HMR never double-registers plugins or drops
native listeners.

To try the page on a phone, run `pnpm exec vite --host` in the app's
directory, after `pnpm build` of what it uses: Vite serves it on the local
network and prints its address, and the phone, on the same Wi-Fi, reloads
each component as it is saved, as the browser does. While it runs, anyone on that network can open the server and
read the project's files through it.

## Building, running and testing

| | Command | Does |
|---|---|---|
| develop | `pnpm dev` | writes `gen/`, then serves the app with Vite beside Studio; a saved spec change rewrites only the `gen/` files whose text changed, which Vite serves without a rebuild, while the check runs again behind it; a spec that is not valid keeps its last good modules (`spec watch` does the same without Studio) |
| check | `pnpm check` | `types` checks `src/`, `test/` and `gen/` with `vibelang --noEmit -p .` |
| build | `pnpm build` (`vibelang`) | checks, and writes JavaScript to `dist/`, as `dist/src/…` and `dist/gen/…` |
| develop | `node --watch --import vibelang/register src/main.vibe` | runs `src/main.vibe` from source, no build, and restarts it when a module it imports changes; a path it resolves against its own file then starts from `src/`, not `dist/src/` |
| run | `pnpm build && node dist/src/main.js` | runs the built `src/main.vibe` |
| explore | `pnpm check` | the `explore` stage serves the page and checks `test/bombadil.ts` with Bombadil in Chromium |
| test | `pnpm test` (`vitest run`) | `test/**/*.test.vibe`, written with `@effect/vitest`, and the property tests of `src/**/*.schema.*` and `*.contract.*`; compiled as they load, no build first ([AGENTS.md, "Tests"](../../../AGENTS.md#tests)) |

| Needs | |
|---|---|
| Node | 26 |
| `dependencies` | `effect`, `@effect/platform-node`, `vibelang-runtime` |
| `devDependencies` | `vibelang`, `vibelang-vite`, `vite`, `vitest`, `@effect/vitest`, `@types/node` |

VibeLang's packages move together, and with one version of Effect: pin them
exactly, at the versions `vibestack init` adds and `vibestack upgrade` keeps
aligned. The compiler writes declarations for other tools under `.vibe/`, even
when it only checks: keep it out of Git, like `dist/`.
