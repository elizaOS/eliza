---
name: qa-testing
description: "Run change-scoped, cached story-driven QA whenever code or a feature is added or changed: plan affected spec/**/*.md stories, verify external emulators, run cached automated story tests, thoroughly exercise changed flows end-to-end to catch bugs, UX gaps, and inconsistencies, crystallize checks into deterministic tests, and stamp receipts."
---

# Story-driven QA testing

Run this skill whenever code or a feature is added or changed, before declaring work done.
Read [AGENTS.md](../../../AGENTS.md) in full once per session.

Formal checks prove the model; story-driven QA exercises the real built application end-to-end against every affected user story to catch bugs, UX gaps, visual or behavioral inconsistencies, and regressions — while skipping untouched stories via content-addressed caching.

## Single source of truth: `spec/**/*.md`

All QA scope derives directly from `Story:` headings in `spec/**/*.md` (`spec/path.md, "Story: <title>"`) and the `src/` and `test/` files that cite them.

- **Never create parallel YAML or Markdown QA test lists** that drift from specs ([AGENTS.md, "Hard rules"](../../../AGENTS.md#hard-rules)).
- If new or changed behavior has no `Story:` heading yet, add the story and rules in `spec/**/*.md` first and complete the [sync skill](../sync/SKILL.md) loop.

### Why Vibestack-native story QA (not `alumnium` or `vostride/agent-qa`)

Neither external tool earns a dependency in Vibestack:
- `alumnium` ships a ~105–124 MB native binary with 19 framework/provider sub-packages and calls a live LLM on every cache miss, breaking offline CI.
- `vostride/agent-qa` uses a non-OSI source-available license (FSL-1.1-ALv2), bundles telemetry (`@sentry/node`) and duplicate pinned Playwright, and also requires live LLM keys on cache miss.

During authoring and triage, **you** (the coding agent) already provide the reasoning, while local runs, remote boxes, and CI must stay fast, offline, and deterministic. `vibestack/qa` embeds their four best patterns natively with zero heavy dependencies:

1. **Accessible role + exact accessible name targeting** (resilient to styling refactors; never brittle CSS/XPath selectors).
2. **Branch-aware, content-addressed per-story cache** in `.cache/qa/receipts.json` (gitignored and excluded from `pnpm check` test inputs).
3. **Structured failure evidence bundles** in `.cache/qa/evidence/<storySlug>/summary.json`.
4. **Two-phase workflow:** thorough agent-driven exploratory QA crystallized into deterministic, story-cited Vitest/Playwright tests and `defineStoryFlow` flows.

## Incremental cached QA workflow

- Run `pnpm qa trace --json` before editing. Follow each affected [story](../../../SPEC.md#story-links)
  through the rule, Quint definition, source, interface and active journey.
  Repair missing links for implemented stories. Keep pure models separate.
- Put the exact story ID in `data-story` and its action in `data-quint` on the
  prototype and rendered control. Exercise the control through the real shell.
  Update both controls, source citation and test together when a heading moves.
- Run `pnpm qa plan --changed --json`, then `pnpm qa run --changed --json`.
  Follow the reported next command, repair failures and rerun the trace.
  Report linked stories separately from current automated passes. Skipped cases,
  stale receipts and manual checks cannot certify a journey.

### 1. Scope to what changed

Plan the minimal set of affected stories first:

```bash
pnpm qa plan --changed --json
```

(In this repository, `node vibestack/spec.ts qa plan --changed --json` runs the same command directly from source. Use `--base <ref>` to diff against a base branch, `--story <query>` to target specific stories, `--all` for a full sweep, or `--summary` on `plan`, `run`, or `status` for compact JSON without the full per-story list.)

`planQa` computes a content-addressed `storyFingerprint` (SHA-256 over the story's prose, its rules, imported specs, citing `src/`/`test/` files and their local and workspace imports, owning `package.json`/`tsconfig.json`/`vitest.config.*` and lockfile slice, `emulators/manifest.json` + referenced emulator files, and QA schema version) and classifies every story:

- **`cached`** — matching passing receipt exists and no changed file touches its closure (**skipped**).
- **`stale`** — story prose, rules, citing code, imported helper, or emulator changed since the last pass.
- **`failed`** — last recorded receipt failed.
- **`new`** — no passing receipt yet.
- **`uncovered`** — no citing test or QA flow covers the story yet.

Check **`unmappedChangedFiles`** in the plan output: if modified `src/` files cite no story, trace which story owns them and add the missing spec citation or story coverage rather than letting code slip past QA.

### 2. Verify external service emulators

Check emulator readiness before running the app or tests:

```bash
pnpm exec vibestack emulate status --json
```

- If the change added or modified an external integration, also run `pnpm exec vibestack emulate audit --json`.
- If any external service lacks a stateful emulator, run the [external-service-testing skill](../external-service-testing/SKILL.md) first so QA runs deterministically offline.
- Note every `unverified` or `stale` emulator in your QA report (and run live capture/verify locally when sandbox credentials are available).

### 3. Run cached automated story QA

Run automated tests strictly for the selected non-cached stories:

```bash
pnpm qa run --changed --json
```

- When every selected story is `cached`, `qa run` skips Vitest completely in milliseconds.
- When stories are `stale`, `failed`, or `new`, `qa run` invokes `vitest run` only on their linked test files, records pass/fail receipts in `.cache/qa/receipts.json`, and writes failure evidence to `.cache/qa/evidence/<storySlug>/summary.json`.
- Pass `--no-cache` only when intentionally forcing a fresh run of already-cached stories.

### 4. Perform thorough exploratory and UX QA on changed flows

Automated checks alone miss subtle UX breaks, visual clutter, and edge-state gaps ([principle-prove-it-works](../principle-prove-it-works/SKILL.md)). For every `stale`, `new`, `failed`, or `uncovered` user-facing story:

1. **Drive the real built app** with its stateful emulators running (`pnpm dev`, `pnpm dev:cf`, or built preview) using Playwright, `attachQaProbes` from `vibestack/qa` (with `OVERFLOW_CHECK_SCRIPT` and `emulatorOrigins` so `/__control/requests` are captured automatically), Bombadil (`explore`), or a live browser.
2. **Walk every affected story end-to-end** across desktop and mobile viewports and light/dark themes.
3. **Actively hunt for defects across six dimensions:**
   - **Functional bugs & spec drift:** wrong transitions, stale state after reload/reset, swallowed errors, or actions allowed when `can(...)` should gate them.
   - **UX gaps & inconsistencies:** dead ends, missing feedback, inconsistent copy/controls across sibling flows, or drift against `spec/**/*.md` and `prototype/` ([design skill](../design/SKILL.md), [make-a-prototype skill](../make-a-prototype/SKILL.md)).
   - **Empty, loading, error, and fault states:** exercise empty data, slow responses, `429`/`503`/stall faults (armed via `POST /__control/fault`), and recovery paths.
   - **Runtime cleanliness:** zero `console.error`, zero uncaught `pageerror`, and zero unexpected HTTP `>= 400` responses.
   - **Layout & overflow:** zero horizontal viewport overflow, clipped text, overlapping overlays, or broken hit-testing.
   - **Accessibility:** valid ARIA roles and exact accessible names, keyboard navigation, visible unclipped `:focus-visible` rings, and legible contrast.

If a check fails during exploratory QA, write a structured evidence bundle via `writeEvidenceBundle` (redacted automatically) so every failure is reproducible.

### 5. Fix root causes, crystallize deterministic tests, and stamp receipts

1. **Fix defects at the root cause** ([principle-fix-root-causes](../principle-fix-root-causes/SKILL.md)) — never patch over a symptom or weaken an assertion.
2. **Crystallize every finding into deterministic coverage:** extend the existing story-cited Vitest/Playwright journey test (or add a `defineStoryFlow` flow) per [AGENTS.md, "Tests"](../../../AGENTS.md#tests). Target controls by accessible role and exact accessible name (`getByRole("button", { name: "..." })`) — never brittle selectors, markup snapshots, or screenshot diffs.
3. **Re-run `pnpm check`** (and the [sync skill](../sync/SKILL.md) if any spec changed).
4. **Stamp passing receipts** so unchanged stories stay cached on subsequent runs:
   - Re-run `pnpm qa run --changed --json` so automated story receipts match the final code.
   - After completing exploratory and UX QA on a story, record its verified receipt against its current fingerprint:
     ```bash
     pnpm qa record --story "<spec/path.md, \"Story: Title\">" --status pass [--evidence <path>] [--note "<what was verified>"] --json
     ```
   - Inspect overall coverage and cache health with `pnpm qa status --json` (use `pnpm qa clean --json` only when intentionally clearing `.cache/qa/`).

## Report

Open with the user's goal ([AGENTS.md, "Working on a task"](../../../AGENTS.md#working-on-a-task)), then summarize concisely:

1. **Scope & cache summary:** stories `cached` (skipped) vs `stale` / `new` / `failed` / `uncovered`, plus any `unmappedChangedFiles` resolved.
2. **Emulator readiness:** `pnpm exec vibestack emulate status --json` result, explicitly flagging any `unverified` or `stale` emulators.
3. **Bugs, UX gaps, and inconsistencies found & fixed:** root-cause fixes applied and deterministic story-cited tests/flows crystallized.
4. **Verification & receipts:** exact `qa run`, `qa record`, `qa status`, and `pnpm check` results.
