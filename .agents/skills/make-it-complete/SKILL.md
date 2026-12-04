---
name: make-it-complete
description: "Finalize a feature to 100% production and merge-to-main readiness: audit every user requirement end-to-end across spec, shell, UI, and CLI; verify Vibestack-compliant tests; update existing docs without adding new ones; query the user for missing production env vars; verify deployment readiness; and loop until complete."
---

# Make it complete

Run this skill after implementing a feature and before declaring work done.
Read [AGENTS.md](../../../AGENTS.md) in full first, once per session.

Hold one bar: finalize the branch **as though this exact code will merge to `main` and ship to production without review**. While [bug-review](../bug-review/SKILL.md) hunts runtime defects and leaks, this pass closes every remaining gap between the user's request and a finished, tested, deployable release.

## The completion loop

Repeat Steps 1–5 until every requirement is implemented and verified against the real artifact ([principle-prove-it-works](../principle-prove-it-works/SKILL.md)), all automated gates are green, and zero production blockers remain — or until the user says to stop:

1. Walk the five audit gates below against the current working tree.
2. Fix every gap (missing behavior, unhandled edge state, missing test, stale doc, or deploy blocker) at its root cause.
3. Re-run the full verification gate after the final edit and re-verify live behavior.
4. **Stop only when** genuinely confident the work is 100% production-ready, the user asks to stop, or progress is genuinely blocked on user input (missing production env vars/secrets, `"signOff": true` awaiting `pnpm accept`, an unprovable obligation, or an ambiguous product decision) — in which case finish every unblocked item first, then ask for those exact inputs.

## 1. Requirements and implementation audit

List every explicit ask in the user's request plus implied production behavior (edge cases, empty/loading/error/disabled states, state resets, permissions, persistence, and UI/API/CLI touchpoints). Trace each item end-to-end on disk and in execution:

- **Spec (`spec/**/*.md`) and `gen/`:** Every story has formalized `###` rules reconciled in `spec/lock.json` ([sync skill](../sync/SKILL.md)); pure domain logic lives in `spec/` (`pure def`) or verified `//@` `.ts` under `src/`; all obligations are proved in `.proof.dfy` ([prove skill](../prove/SKILL.md)) — never run `pnpm accept unproved` unless the user asks.
- **Shell (`src/`, `.vibe`/`.ts`):** Zero stubs, `TODO`/`FIXME`, placeholder responses, hardcoded fake data, mocked-out paths, or no-op effects (`Effect.succeed(undefined)`). Every spec event, output, and error (`Rejected`, `NotAnEvent`, `NotAState`, `NotASender`) is handled; external inputs pass through boundary schemas or `decodeEvent`/`decodeState`/`decodeSender`.
- **UI (`src/**/*.tsx`, `@repo/ui`):** Spec-owned state and actions flow through `useMachine` / `useMachineSelector` with controls gated on `can(...)` ([shell skill](../shell/SKILL.md)); all states work across mobile/desktop and light/dark themes using design tokens ([design skill](../design/SKILL.md)).
- **Scripts:** Operational, seeding, inspection, validation, and migration levers are typed scripts in the owning package's `package.json` with `--json` output, never loose files.
- **One path and repo hygiene:** Replaced code, feature flags, compatibility shims, and stray comments are gone ([AGENTS.md, "Hard rules"](../../../AGENTS.md#hard-rules) and ["Writing code"](../../../AGENTS.md#writing-code)); `gen/`, `.spec-cache/`, `.studio/`, and `spec/lock.json` were never hand-edited.

## 2. Vibestack-compliant testing audit

Apply [AGENTS.md, "Tests"](../../../AGENTS.md#tests) and [principle-test-behavior-not-implementation](../principle-test-behavior-not-implementation/SKILL.md) strictly so tests catch real user-facing failures without redundant or brittle checks:

| Verify present (where applicable) | Never add or do |
|---|---|
| End-to-end journey tests through real `src/` for every story that leaves the verified core (never touching only `gen/`) | Tests restating guards, transitions, rules, or laws the spec already proves (outside a shell journey) |
| Real local services (DB, server, queue, filesystem, `workerd`) — fake only costly, irreversible, or unrunnable external services once at the network boundary; never mock own code | Mocks of internal application code, assertions on helper call counts, or checks `vibelang` types already enforce |
| Valid spec citations on every test; search and extend an existing journey before adding a test or file | Assertions on UI copy, labels, page titles, markup, styles, snapshots, or screenshots |
| Conformance drivers in `test/drivers/` (`import type` from `gen/` only) for shells keeping state via `machineOver`/`apply`; property tests for `src/**/*.schema.*` and `*.contract.*` | Weakening or deleting existing tests to pass (fix code, update assertions only when the spec changed and cite the rule, propose deletions to the user) |
| `pnpm test:browser` + `pnpm check` `explore` (Bombadil, with `test/bombadil.ts` properties where warranted) for packages serving `index.html`; `pnpm test:deploy` for Workers/Static Assets/DOs | Separate ad-hoc test scripts or manual setup steps required to run tests |

## 3. Existing documentation discipline

Check whether any **existing** docs reference changed behavior, commands, config, bindings, or APIs — including [README.md](../../../README.md), [SPEC.md](../../../SPEC.md), [CONTRIBUTING.md](../../../CONTRIBUTING.md), [AGENTS.md](../../../AGENTS.md), `design.md`, existing package docs, and JSDoc on `@repo/ui` components/props. Update them to stay accurate.

**Do not add docs where none exist** and never create new Markdown files ([AGENTS.md, "Hard rules"](../../../AGENTS.md#hard-rules)).

## 4. Production environment variables and secrets

Audit every env var, secret, and platform binding read at build, runtime, or deploy time (`process.env`, Worker bindings, `alchemy.run.ts`, `turbo.json` `env`/`passThroughEnv`, `.github/workflows/ci.yml`, deploy workflows):

- **Validate at the boundary:** Parse required config into typed domain values and fail fast when missing or invalid — never silently fall back to dev-only or insecure defaults in production.
- **Keep secrets safe:** Never commit secrets, log them, expose them to client bundles (`VITE_*`), or pass them through cached Turborepo tasks (`CLOUDFLARE_*` / `ALCHEMY_*` belong only in `passThroughEnv` on `cache: false` tasks; see [alchemy skill](../alchemy/SKILL.md)).
- **Query the user for missing production variables:** If production requires any env var, secret, or external resource ID that is not yet configured or confirmed, never guess or ship placeholder values. Ask the user explicitly with a concise table:

| Name | Kind (`secret` / plaintext) | Purpose & consumer | Where configured | Expected format |
|---|---|---|---|---|

## 5. Deployment and merge-to-main readiness

- **When the code will be deployed** (follow [alchemy skill](../alchemy/SKILL.md)):
  - Confirm `alchemy.run.ts` / `deploy/` typechecks via its isolated `deploy/tsconfig.json`, uses `resolveStage` + `assertStageGuard`, and retains stateful resources (`Alchemy.RemovalPolicy.retain()`).
  - Run `pnpm deploy:plan` (or `pnpm exec alchemy --fast-distilled plan --adopt --stage <stage>`) to confirm safe bindings and zero unintended Durable Object `deleted_classes` or destructive replacements.
  - Confirm `pnpm test:deploy` passes in local `workerd`, prebuilt assets hash cleanly, post-deploy `Alchemy.Action` (`verifyDeploymentEndpoints`) covers new endpoints/routes, and CI/deploy workflows keep PR checks secret-free.
- **Run full automated gates after the final edit:**
  - `pnpm verify` when defined; otherwise `pnpm check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`, `pnpm test:browser` (web packages), `pnpm test:deploy` (deployable packages), and `pnpm analyze` (when defined).
  - When `vibestack/` or `vibestack/studio/` changed, confirm `pnpm selftest` passes with new cases and [sync skill](../sync/SKILL.md) rows.
  - Confirm [bug-review](../bug-review/SKILL.md) completed with zero unresolved `P0`/`P1` findings, and `spec/lock.json` is up to date (`pnpm check` clean with no unrecorded spec changes, or note `pnpm accept` awaits the user under `"signOff": true`).
- **Clean branch:** Inspect `git status` and `git diff` so only intended changes remain (no temp/debug artifacts, `.alchemy/`, `.wrangler/`, or `.vibe/`); run `pnpm exec vibestack clean` if using worktrees ([worktrees skill](../worktrees/SKILL.md)).

## Report

Open with the user's goal ([AGENTS.md, "Working on a task"](../../../AGENTS.md#working-on-a-task)), then report concisely:

1. **Requirements coverage:** checklist of user requirements and how each was verified.
2. **Tests & verification:** journeys/drivers/properties/deploy tests added or extended, exact commands run and results, plus the [sync skill](../sync/SKILL.md) "When you stop" items if `spec/` changed.
3. **Documentation:** existing docs updated, or confirmation that none needed updates and no new Markdown files were added.
4. **Production env vars & secrets:** confirmed configuration and any missing variables queried from the user.
5. **Deployment & merge readiness:** deploy plan, `pnpm test:deploy`, CI, and working-tree status, plus anything awaiting the user (`pnpm accept` under `"signOff": true`, or production secrets).
