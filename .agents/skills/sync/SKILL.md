---
name: sync
description: Bring the stories, rules, Quint model and generated TypeScript of this repository back into step. Use after any change to spec/**/*.md or src/, when the user adds or edits a story or rule, when they edit Quint by hand, or when `pnpm check` shows a ✗.
---

# Sync the spec

Read AGENTS.md in full first, once per session.

## The loop

1. Run `pnpm check`. Each `✗` line is something to resolve; `-` lines are
   stages skipped because of a `✗` above, or that this platform cannot run.
   Under `review` it prints a changed rule's prose and Quint, a story's text
   and rules, and a contract's `//@` lines; for a **new** rule, read it in the
   spec. Without sign-off (the project's `signOff` setting is off, the
   default) a check that passes everything else records those items and
   prints them as `✓ review … recorded as reconciled`; read them the same way.
   Commit the `spec/lock.json` it writes: a CI that runs `pnpm check
   --frozen` fails on each item the branch's ledger does not record.
   The last line, `next:`, names what to do first.
2. Resolve what `next:` names, using the table below, by editing `spec/**/*.md`
   (and `src/`, the tests or a driver only when `types`, `tests` or `traces`
   asks for it, or when a story you formalized leaves the verified core: then
   search the tests for its citation and extend the journey that has it,
   AGENTS.md "Tests").
3. Run `pnpm check` again. Repeat until the only `✗` lines are `proof`
   obligations you could not prove (see below), the `review` items they keep
   from being recorded (**nothing was recorded: fix the stages above first**),
   and, with `"signOff": true`, `review` items other than **story has no
   rules** and **not formalized**.
4. Stop and report (see "When you stop").

Give up and report after five rounds on the same failure.

## What each failure asks of you

| Report says | Translate |
|---|---|
| `review` … **document changed** | Read the title, introduction and links; confirm that they describe the spec and point to the intended children. |
| `review` … **story has no rules** | Story → rules. Under the story, write one `###` rule for each thing the story requires: a sentence a product owner would call true or false. Then write each rule's Quint. If the story makes a new kind of state possible, add a `sometimes` rule for it. |
| `review` … **new story** or **story changed** | Story → rules. Check that the story's rules, listed under it, say everything it asks for; write the missing ones. |
| `review` … **not formalized** | Rule → model. Write Quint that says exactly what the sentence says and no more. If that model then breaks a rule, the trace shows what the sentence left out. |
| `review` … **prose changed** | Rule → model. If the meaning changed, change the Quint to match. If only the wording changed, leave the Quint. |
| `review` … **model changed** | Model → rule. Someone edited the Quint. Rewrite the sentence so that a reader of the prose alone is not misled. |
| `review` … **model changed through** … | Model → rule. The Quint of a rule this one relies on changed; the report names its definitions and rule when it can. Check that this rule's sentence is still true of them; rewrite it if not. |
| `review` … **prose and model both changed** | Read both halves and make sure they moved to the same place. |
| `review` … **new** | Read the rule's prose and Quint in the spec and make sure they say the same. |
| `review` … **removed or renamed** | A rule: check that no story still depends on it. A story: check that its rules moved with it or went too. |
| `review` … **new contract** or **contract changed** | Read the `//@` lines printed under `src/`. Check they say what the code must do, and no less than the rules it serves. |
| `review` … **obsolete simulated-only proof exception** | List the exception in your report. The obligation now proves or is gone, and the next recording of the review clears the exception: a green check, or the user's `pnpm accept` with `"signOff": true`. |
| `review` ✓ … **recorded as reconciled** | Not a failure: without sign-off the check recorded what moved, printed under it. Do for each item what its status asks in this table, as if it had failed, and list what you changed in your report; the user reads the record in the diff. |
| `review` … **which a check with --frozen does not record**, or **a check would rewrite it** | A `pnpm check --frozen` found what the branch's `spec/lock.json` does not hold. Run `pnpm check` where you work, do for each item what its status asks, and commit the `spec/lock.json` it writes. |
| `review` … **sources changed while the check ran** | A file the check read was edited during the run, by a test, a watcher or you, so nothing was recorded. Run `pnpm check` again once nothing is editing. |
| `review` … **cited by** `file:line` | The rule's meaning moved, and that test or shell line cites it. Read each again against the rule as it is now; change an assertion only where the rule now asks for something else, and name it in your report. |
| `review` … **contract removed** | A `src/` file lost its last `//@` or was deleted. Check that nothing still relies on what it proved. |
| `model` | Fix at the reported `spec/…:line:col`. SPEC.md lists what Quint is supported and which names are refused. |
| `model` … `<instance>` **breaks** `wf…`, "…" (`spec/kinds/…:line` or `std/kinds/…:line`) | An instance, the `pure val` at the reported line, does not meet the rule of its kind that the message names with its heading and line (SPEC.md, "Kinds and instances"); what follows the colon is what the rule found, such as a step the machine does not have or a step with a sender its guard refuses. Decide which is wrong: the instance, usually; the machine's guard, if the instance says what the user wants; or the kind's rule. Fix that one, and tell the user if it was a guard or a rule. `beside the project's other …` means the rule looked at every instance of that type in every spec, and the lines printed are the ones that clash. |
| `model` … `<instance>` **names the step** … **whose guard** … **says something of `by` together with the state** | A kind's rules read who each step's guard can admit, and this guard's condition on the sender cannot be listed because it also reads the state or another parameter (`by == Owner or o.open`). Write what depends on `by` alone as a conjunct of its own, or as a definition that takes `by` alone, and keep the rest in another conjunct. If the rule really is "this sender, in that state", it cannot be bound by an instance: say so to the user. |
| `model` … `<instance>`: … **is taken**, by a field of the instance, a name of the spec or one the generated code uses | gen writes each instance into `gen/<name>.ts` under its own name, beside an interface named after it with a capital (`holdRoute`, `HoldRoute`), and into the Effect adapter. One of those names is already a type or definition of the spec, a name the generated code keeps for itself (`apply`, `Machine`, `step`, …), or a field the kind derives. Rename the instance. |
| `model` … **a spec under kinds/ is a kind** … **no machine**, or **the module name machine is** the tools' | A spec under `kinds/` is read as a kind, a library: move its `initial` and transitions to a spec outside `kinds/`. A project's own `spec/machine.md` would take the name of `std/machine.md`, which every kind imports: rename the spec. |
| `model` … could not be evaluated | Quint could not compute a kind's rule on the instance named, or on the project's instances of a type, for the reason printed after it: usually a partial operation in the rule or the instance, such as an index outside a list. Fix the rule or the instance where it says. |
| `model` … a **`wf`**, **`wfAll`** or **`derived`** **rule takes** … | A kind's rule is not in the shape gen can ask of an instance: `wf<Rule>(x: K)` and `derived<Name>(x: K)` take one instance of a record type the kind declares, and `wfAll<Rule>(xs: List[K])` takes one entry per declaration. A `wf` rule returns the set of problems, or a bool. Rewrite the rule in that shape. |
| `always` with a trace | Model → rule. The trace reaches a state that breaks the named rule; its last lines name the event and its guard. Decide whether the user would want that trace forbidden. If so, write the **reason** as a new rule and guard, such as "a payment may not exceed the balance". Only if you cannot find the reason, use the fallback the report offers: refuse the event when its result would break the rule. If the trace is fine and the `always` rule is wrong, fix the rule and say so. |
| `always` … **calls it, so it may be a helper taken for an event** | The event the trace ends with is a definition other transitions call, which the tools took for an event because it takes the state first and returns it. If nothing outside the model sends it, give it the state as its second parameter, or return something smaller ([SPEC.md](../../../SPEC.md)), and drop it from any driver; if it is a real event, guard it as above. |
| `always` in a nightly check | The fixed nightly profile found it. Treat it as any other trace; the printed command repeats it. |
| `always` … "the law … is false for" | The law or the function is wrong for those arguments. Fix whichever does not say what the prose says. |
| A tool **had no complete processor accounting or measurable progress** | The runner could neither read the full tool process tree nor observe progress for an hour. Check access to the process table and the host's CPU counters, then rerun the check. |
| `always` … "the simulator could not run" | A definition failed while being evaluated: usually a list index out of range, a missing map key or a division by zero. Guard it in the definition that uses it. When it says **used more than 60 minutes of processor time**, a `sometimes` goal is too rare to reach: raise the `weight_` of the events on its path, or narrow the `…Values` that make the path unlikely. |
| `sometimes` not reached | A guard is too strict, a transition is missing, or the goal needs specific values or a rare sequence. Define `<param>Values` for values other checks should sample, or an `eval_witness_<rule>` path for the goal. |
| `sometimes` … **never happened** | The guard refused its event in every state reached, so every rule holds of it trivially and the story behind it may be impossible. Find which clause never holds: loosen the guard, add the transition that leads to the states it needs, or define `<param>Values` that it allows. For a rare but reachable event, give an `eval_witness_<guard>` path ending in its guarded transition. If there is no such known path and the event can only happen after more than 100 events, say so in your report; do not remove the event or weaken the guard to make the check pass. |
| `sometimes` ✓ … **never seen to refuse** | Not a failure. For each guard listed, check that it refuses what its rule says. If it only restates an `always` rule, keep it when it protects `enabled` from outside input; if it was meant to refuse something, write what, or define `<param>Values` that it refuses. List these guards in your report. |
| `replay` | Generated TypeScript and Quint disagree. That is a bug in the tools, not in the spec. Stop and report it. |
| `types` | Update `src/` and the tests to the new generated contract. The compiler is `vibelang` (the `shell` skill): `.vibe`, `.ts` and `.tsx` are checked together, and an `EK…` error ends with its repair. |
| `proof` … "only .ts files under src/ are proved" | A `//@` in a `.vibe` file or another script. Move what it specifies into a `.ts` file, or remove the annotation. |
| `types` … not assignable to parameter of type **`Sender<…>`** | Where the argument is itself a `Sender` of another name, the event's guard never admits that sender (`admits` in `gen/<name>.ts`): send the event as one it admits, or, if the spec is what is wrong, change the guard and tell the user. Otherwise the shell passes `send`, `receive` or `apply` a sender nothing signed in: a literal, or what `parseSender` or `decodeSender` returned. Take it from the package's `*.auth.vibe` module, the one place that calls `authenticated`, imported from the package's own `gen/_machine.ts`; write that module if there is none, from how the program knows who is asking, never from what the caller sent (SPEC.md, "Proofs, receipts and senders"). |
| `types` … not assignable to **`Accepted<…>`** or **`Receipt<…>`** | A proof or a receipt written by hand, the proof of another step or machine, or the receipt of another package. Pass what `send` or `apply` returned for the event the receipt is for, unchanged, to `fileReceipt`; for an effect the spec does not model, `fileDebt`. Where a kind's lowering in another package takes the receipt, file it through the instance's `Bound` (`bound.receipt(effect, proof)`, `bound.debt(effect)`), which files it with the runtime of the package that owns the machine (SPEC.md, "Kinds and instances"). |
| `types` … **`Secret<…>`** is not assignable, or no overlap with it | The shell reads a secret as what it holds: compares it, returns it, passes it where a plain value is wanted, or makes one from a plain value. Take a secret in through `Schemas.<Type>`, `decodeEvent`, `decodeState` or `receive`, keep it in the state and send it in events as it is, and let out only what the spec's `declassify…` functions return. If the program really needs what it holds, the spec decides that: write a `declassify…` function and tell the user what it lets out (SPEC.md, "Secrets"). |
| `lint:js` … **`machine/casts`** … **A secret is never asserted** | An `as` or a type guard that names a secret type, under any name, an `as` of a value or to a type that holds one, or a secret in a template, beside `+`, given to a log or `String`, or in a list made text by `join`. Do as the row above says; never assert or print a secret (SPEC.md, "Secrets"). |
| `types` … is not assignable to **`Valid…`**, or **`'holds'` is missing** in **`Holds<…>`** | The shell passes a value the spec's `valid<Name>` predicate never held of where its brand is wanted, makes one from a literal, a copy or arithmetic, or writes to one. Pass the value through the generated predicate first (`if (validGeometry(g)) resize(g)`), or decode what came from outside through `Schemas.Valid<Name>`; never assert the brand. If the value is right and the predicate refuses it, the spec decides: change the predicate and tell the user (SPEC.md, "Checked values"). |
| `lint:js` … **`machine/casts`** … **A checked value is never asserted** | An `as`, or a type guard of the program's own, that names a `Valid…` type of `gen/`, `Checked` of the runtime, or a type that holds one in a field. Do as the row above says (SPEC.md, "Checked values"). |
| `lint:js` … **`machine/egress`** … **hands what a secret holds to its sink** | A module not named `*.egress.ts` or `*.egress.vibe` names a `declassifyTo<Sink>` function. Move the call, with the sink it feeds (the request that carries the header, the signer), into the package's egress module, and export from it what the rest of the shell needs: the signed request, never the text. Never rename a module to `*.egress.*` to pass: review reads each one as where a secret leaves (SPEC.md, "Secrets"). |
| `lint:js` … **`machine/egress`** … **goes straight into the call that sends it** | In the egress module, what a `declassifyTo…` call returned is kept elsewhere, returned, exported, thrown or `yield*`ed in an error, or given, here or in a function of the module it passes through, to a log, `String`, `JSON.stringify`, `Effect.fail…`, `Effect.succeed…` or an error. Hand it, directly or through a `const`, to the call that sends it to its sink, and return what that call returns; if what reaches a log or an error must say something of the secret, write a `declassify…` function that returns only that, and tell the user what it lets out (SPEC.md, "Secrets"). |
| `types` … Cannot find module **'vibestack/machine'** | Code written before the runtime moved into `gen/`: vibestack no longer exports it. Import the same names from the package's own `gen/_machine.ts` by relative path (`../gen/_machine.ts` from `src/`), and run `spec gen` if that file is missing (SPEC.md, "Proofs, receipts and senders"). |
| `lint:js` … **`machine/own`** | The file imports a `_machine.ts` from a `gen/` other than its own package's: the root's, another package's, or one by package name. Import it from the package's own `gen/_machine.ts` by relative path. A proof or a sender made through another package's copy does not fit this package's types: pass across the boundary the state or the identity, and let this package's machine make its own (SPEC.md, "Proofs, receipts and senders"). |
| `types` … no tsconfig.json | Run `vibestack init` to add one. A spec-only package passes without one (✓). |
| `proof` … "not proved" | It holds in simulation; it is yours to prove. First decide whether it is true for every state that satisfies all the rules. If it is not (you can name such a state), no proof can help: the missing fact about reachable states becomes a new `always` rule, a discovered rule. If it is, prove it in the unit's proof file, `spec/<path>.proof.dfy` or `src/<path>.proof.dfy`: copy the obligation's `lemma …_ensures` header from `gen/proof/<unit>/<unit>.dfy` and write its body, calling `ProofLib` lemmas and your own helper lemmas (the `prove` skill, "Proof files"). Only what you cannot prove goes in your report, with what you tried; recording it as simulated only is the user's last resort, not yours. |
| `proof` … "Dafny could not check it" | The generated or hand-written code is not something Dafny accepts (an unguarded lookup, index or division, or a wrong annotation), or the proof file is refused or does not verify: a stale header, a forbidden construct, a helper lemma that fails. The lines under it say which, with the file and line. |
| `proof` … "belongs to no proof unit" | A stray proof file. Rename it to `spec/<path>.proof.dfy` for `spec/<path>.md`, or `src/<path>.proof.dfy` for a `src/<path>.ts` that contains `//@`; or delete it. |
| `proof` … "has nothing to prove" | A proof file beside a spec that defines no type or value of its own (prose only, or only imports), which has no proof unit. Delete it; or, if the spec's stories are meant to have rules, write them and their Quint, then prove what is left in that file. |
| `proof` … "the proof stage needs Dafny 4.11 on the PATH" | Dafny is missing or not 4.11.x. Run `pnpm exec vibestack doctor --install-dafny` or tell the user; do not work around it. |
| `proof` … "needs a Z3 solver", or "did not say its version" | No Z3 is bundled with Dafny, beside it or on the PATH, or Dafny or its solver did not answer, as a busy machine can make it. Check again; if it persists, run `pnpm exec vibestack doctor --install-dafny`, whose Dafny brings the Z3 CI proves with. |
| `proof`, a `src-…` unit | Fix the hand-written code, its `//@` annotation, or its proof file. The full output is in `gen/proof/<unit>.log`. |
| `tests` … citations name no story or rule | Cite the story or rule by its heading as the spec now has it. If it was removed, the test that cites it is yours to review: does any rule still ask for what it checks? |
| `tests` … **cite no story or rule** | Cite the story or rule each listed test serves: on the test, on the `describe` or layer around it, or in the file's header. If it serves none, fold what it checks into the journey that does, or propose deleting it. |
| `tests` … **touch only generated code** | The test checks what the spec proves. Route it through the `src/` code a user's input reaches, as a step of the journey it belongs to, or propose deleting it. An import added only to pass is a workaround. |
| `tests` … **a driver imports gen/ as types only** | The listed `test/drivers/` line imports the oracle it is compared with. Reach the application through its own entry point, and import from `gen/` with `import type` only. |
| `tests` … "generated tests: … no test" | A `src/**/*.schema.*` or `*.contract.*` module yields no property test; the lines say why. Make it export an Effect Schema whose values can be generated, or a `contract({ … })` that declares a property; or rename it if it is neither. |
| `tests` ✓ "test/ had nothing to run it: added …" | Not a failure: `check` gave the package the `test` script and Vitest configuration `vibestack init` writes. Keep them; install if Vitest is missing. |
| `tests` ✓ `note:` … consolidate | Two test files for one runner and language, or one of 15,000 lines: merge them, extending journeys rather than repeating setup, when you next work there. List it in your report. |
| `tests` ✓ `note:` no test or driver checks … | A story of that spec that leaves the verified core needs a journey that cites it, and a shell that keeps the machine's state a driver. If none does, say so in your report. |
| `tests` … fail | Fix the application in `src/`. Change an assertion only where the spec now asks for something else, and name the assertion and its rule in your report. A test that only restates what the spec proves, or breaks AGENTS.md "Tests", you propose for deletion in your report; never delete one to make it pass. |
| `traces` … **the program departs from the spec** | The application in `src/` disagrees with the spec on the printed trace or probe. A probe of a malformed input means the shell takes input without `decodeEvent`, or keeps what it read without copying it. Fix the application; if the spec is what is wrong, change the rule and say so. Never edit a recorded trace or a saved counterexample to pass. |
| `traces` … **the program departs from the spec** … **filed a receipt** or **filed receipts of** | The shell's receipts disagree with what the spec did with the event: a receipt for an event the spec refuses, one filed from an earlier event's proof or another machine's, or, for a transition the driver's `options.receipts` names, an accepted event that files none of an effect, or one twice. File each receipt from what `send` or `apply` returned for that very event, only once it is accepted, and on every path that does the effect; if the shell is right and the driver names effects it should not, fix `options.receipts` and say so (SPEC.md, "Receipts in traces"). |
| `traces` … **saved the counterexample** `test/counterexamples/…` | A journey or walk disagreed, and its shrunk trace is now replayed first on every run. Decide which side is wrong: the application, if the spec says what the user wants; else the rule, and say so. Keep the file and list it in your report: it is a regression test. |
| `traces` … **the run did not get as far as comparing** … "fill in reset, dispatch and observe" | `check` wrote this driver because `src/` keeps the machine's state. Write `reset`, `dispatch` and `observe` on the application's own entry point (SPEC.md, "Conformance"), and `receive` if the shell decodes untrusted input. |
| `traces` … **the run did not get as far as comparing** … "the spec has outgrown" | A saved counterexample sends an event the spec no longer has. Rewrite its events to what the spec now calls them, or delete the file if what it caught is gone, and say which in your report. |
| `traces` … **the run did not get as far as comparing**, otherwise | The driver could not run: it threw, exports no `driver`, did not finish, or is named after no state machine. The lines under it say which; fix that. |
| `explore` … **the page breaks** … | Bombadil reached a state of the page that breaks the named properties; the actions before it are printed. Fix the page. If the property in `test/bombadil.ts` no longer says what the rules ask, fix it instead and say so. The run is saved in `test/__traces__/bombadil` and replayed first; `pnpm exec bombadil browser inspect test/__traces__/bombadil` shows each state. A bug worth keeping fixed becomes a step of the journey it broke. |
| `explore` … **still breaks, in the replay** | The saved run still breaks the page. Fix the page or the property, as above; never delete the saved run to pass. |
| `explore` ✓ … **so it was removed** | Not a failure: the saved run breaks nothing now, or no longer applies to the page as it is, and a fresh exploration followed. |
| `explore` … **is kept, to be replayed when it can be** | The saved run could not be replayed for the reason printed before it (no address, no Chromium, Bombadil stopped). Resolve that reason as its own row says; the run stays until a replay shows whether the page still breaks. |
| `explore` … **no start or dev script that serves it** | The package has an `index.html` that nothing serves. Add a `start` or `dev` script, not the studio, that serves it and prints its `http://localhost` address. |
| `explore` … **printed no http://localhost address** | The script ended, or said nothing within 300 s; its last lines are printed. Make it serve the page and print where. |
| `explore` … **took no action** | Chrome took the whole budget to start, or the page never settled between actions. Run again on a less busy machine; if it persists, find what keeps the page busy. |
| `explore` … **found no Chromium**, **could not explore the page**, **the browser stalled**, **bombadil used more than**, **bombadil ran for more than** | Bombadil or its browser could not run. For no Chromium, `pnpm exec playwright install chromium`, or set `CHROME`. Otherwise read the printed output. Tell the user; do not work around it. |
| `-` `explore` … **Bombadil runs on** | Not a failure: Bombadil has no executable for this platform, and CI explores the page. |
| "another check or accept is running" | Wait for that process and run again. If it no longer exists, delete the lock file the message names. |

## Rules for what you write

- Prose and Quint are two statements of the same rule. Neither is senior: the
  half that changed last is the one the user meant.
- Quint is only read from blocks under a `###` rule. If you add a definition
  to an existing rule's block, check that the rule's sentence still covers it;
  otherwise give it its own rule.
- A rule that the checks forced, and that the user did not write, goes under
  the story it belongs to, in the user's vocabulary, with a sentence beginning
  "Discovered by simulation:" or "Discovered by the proof:" that says what
  went wrong without it.
- Everything in [AGENTS.md](../../../AGENTS.md), "Hard rules", applies.

## When you stop

Tell the user, in this order:

1. **Rules added** from their stories.
2. **Rules discovered** by the checks, each with what went wrong without it.
   These need their confirmation most.
3. **Rules changed**, and which half you changed to follow the other.
4. **Proved by hand**: proof files you wrote or changed, and which
   obligations they prove.
5. **Tests**: journeys added or extended, each with what it covers that the
   checks cannot (search the tests for a rule's citation before adding one:
   extend the journey that has it), drivers written, counterexamples saved
   and which side you fixed, properties added to `test/bombadil.ts`, what
   `explore` found and which side you fixed, and tests you propose to delete.
6. **Not proved**: obligations that hold in simulation only, if any, each
   with why you could not prove it.
7. **Could not formalize**: anything in a story you left out, and why.

Then ask them to read the diff of `spec/`, `src/` and the tests, where
`spec/lock.json` shows what the check recorded; where the project sets
`"signOff": true`, ask them to read it and run `pnpm accept`.
