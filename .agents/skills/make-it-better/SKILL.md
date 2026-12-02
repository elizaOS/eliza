---
name: make-it-better
description: "Elevate a working feature into its clean, canonical, production-ready version: research user intent and codebase patterns, align with Vibestack idioms, strip UI slop and match visual prototypes, consolidate duplicates, and delete all legacy or patched-over code paths."
---

# Make it better

Run this pass after a feature works and passes initial checks, before declaring it done.
Read [AGENTS.md](../../../AGENTS.md) in full once per session.

Working code is a draft. Step back and turn it into the clean, canonical, production-ready version with no trace of earlier iterations.

## 1. Research intent and codebase patterns

- **Elevate user intent.** Re-read the user's request, any supplied prototype or reference, and touched `spec/**/*.md` stories. Where the user underspecified behavior, structure, or interaction, choose the thoughtful, high-craft version they would want ([principle-experience-first](../principle-experience-first/SKILL.md)).
- **Study existing patterns.** Inspect sibling specs, VibeLang services, `@repo/ui` components, `tokens.json`, and `packages/cli` commands—plus established conventions for the domain—so the feature fits the repository like native code.
- **Challenge the shape from first principles.** Ask: *if we built this from day one knowing what we know now, would it look like this?* ([principle-redesign-from-first-principles](../principle-redesign-from-first-principles/SKILL.md)). Reshape into the cleaner design instead of polishing a bolted-on compromise.

## 2. Make the code canonical and unified

Align every layer with [AGENTS.md, "The stack"](../../../AGENTS.md#the-stack):

- **Right layer.** Move pure domain rules and derived calculations out of `src/` into Quint `pure def` and rules in `spec/**/*.md` (or proved `//@` TypeScript contracts via [prove](../prove/SKILL.md) only when Quint cannot express them). Keep `src/` thin: VibeLang `.vibe` on Effect 4 for services and I/O ([shell](../shell/SKILL.md)), and React `.tsx` over `useMachine` / `useMachineSelector`.
- **Reuse and boundaries.** Replace ad-hoc one-offs with existing workspace services, `@repo/ui` primitives, `tokens.json` utilities, and typed `packages/cli` subcommands (`--json`). Honor root barrel exports (`"."` in `exports`; no subpath code imports).
- **Stronger domain types.** Apply [principle-model-the-domain](../principle-model-the-domain/SKILL.md) and [typescript-best-practices](../typescript-best-practices/SKILL.md): discriminated unions (`kind`) and exhaustive matches over boolean or optional-field bags, branded primitives at boundaries, types derived from schemas or `gen/`, and no unjustified `as` casts.
- **Code hygiene.** Enforce [AGENTS.md, "Writing code"](../../../AGENTS.md#writing-code): strip non-directive code comments, `useEffect`/`setTimeout` workarounds, `console` calls, and needless `try` blocks or defensive guards for impossible internal states.

## 3. De-slop the UI and match any visual prototype

For anything a person looks at, run the [design skill](../design/SKILL.md) review passes and push for visual calm and fidelity:

- **Strip UI slop and visual busyness.** Cut eyebrows/kickers, gratuitous expandable or collapsible regions (accordions, "show more" drawers hiding primary content or filler), explainer paragraphs, disclaimer banners, sub-header blurbs, redundant labels, decorative chips/pills/badges, and unnecessary nested cards, borders, or dividers.
- **Make it more visual.** Replace prose with layout, hierarchy, charts, bars, icons, color, shape, or clean SVG diagrams while keeping `aria-label`/`alt` and WCAG AA contrast. Let whitespace separate sections.
- **Match the user's visual prototype.** When the user supplied a visual prototype, mockup, or reference screenshot, compare it side-by-side with the running UI across layout, hierarchy, proportions, spacing/density, typography scale, token-mapped color roles, and states. Close every drift where the implementation grew extra chrome, heavier containers, wordier copy, or off-proportion spacing; keep a deviation only when required by a spec rule or WCAG AA contrast, and note why.
- **Component and token craft.** Keep styling strictly on `tokens.json` utilities, extend `@repo/ui` components rather than creating parallel variants, and refresh generated stories (`pnpm gen`) when shared components change.

## 4. Consolidate, deduplicate, and erase legacy residue

Leave the touched surface simpler and smaller than you found it ([principle-subtract-before-you-add](../principle-subtract-before-you-add/SKILL.md), [principle-minimize-reader-load](../principle-minimize-reader-load/SKILL.md), [principle-laziness-protocol](../principle-laziness-protocol/SKILL.md)):

- **Consolidate and deduplicate.** Merge duplicated logic, schemas, data mappers, hooks, CLI helpers, and UI patterns into one canonical home. Share code only when genuinely reused or compressing real complexity; collapse single-caller wrappers, pass-through layers, and speculative abstractions.
- **Zero legacy trace ("One path").** Apply [principle-migrate-callers-then-delete-legacy-apis](../principle-migrate-callers-then-delete-legacy-apis/SKILL.md) to migrate all callers in the same wave and delete every trace of earlier iterations: old branches, fallback paths, compatibility shims, v1/v2 switches, transitional feature flags or env toggles, unused exports, dead props/types/schemas/tokens, and patched-over workarounds.
- **Guardrails.** Keep edits purposeful—no churn on unrelated code. Never edit `gen/`, `.spec-cache/`, `.studio/`, or `spec/lock.json`; never create new Markdown documents; never silently weaken or delete a spec rule or test ([AGENTS.md, "Hard rules"](../../../AGENTS.md#hard-rules)—propose test deletions instead of deleting them yourself).

## 5. Verify

Prove the improved version against the real artifact ([principle-prove-it-works](../principle-prove-it-works/SKILL.md)):

1. If any `spec/**/*.md` changed, complete the [sync skill](../sync/SKILL.md) loop.
2. Run `pnpm check`, `pnpm lint`, and `pnpm analyze` (when defined) and confirm every gate is green.
3. For UI changes, inspect the running app (`pnpm dev` or built preview) across desktop/mobile viewports and light/dark themes—and side-by-side with any user prototype—verifying visual clarity, contrast, and interactions. Do not commit screenshot-comparison tests ([AGENTS.md, "Tests"](../../../AGENTS.md#tests)).

## Report

Summarize concisely when done:

1. **Intent & canonicality:** architectural, spec/type, or codebase-unification upgrades made.
2. **UI & prototype alignment:** slop removed, visual upgrades, and alignment with any user prototype (noting intentional cuts or spec/accessibility deviations).
3. **Consolidation & cleanup:** duplicates merged, layers collapsed, and legacy/patched-over code paths deleted.
4. **Verification:** commands run (`pnpm check`, `pnpm lint`, `pnpm analyze`, live UI check) and status.
