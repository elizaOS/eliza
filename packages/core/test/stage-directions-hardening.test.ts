// spec/core/protocols.md, "Story: Share canonical values across hosts and plugins"
import { assert, it } from "@effect/vitest"
import { looksLikeStageDirection } from "../src/utils/stage-directions.vibe"

it("looksLikeStageDirection fails closed on non-string inputs", () => {
  assert.strictEqual(looksLikeStageDirection(null as unknown as string), false)
  assert.strictEqual(looksLikeStageDirection(undefined as unknown as string), false)
  assert.strictEqual(looksLikeStageDirection(42 as unknown as string), false)
  assert.strictEqual(looksLikeStageDirection({} as unknown as string), false)
})

it("looksLikeStageDirection rejects ASCII control characters such as NUL and newlines", () => {
  assert.strictEqual(looksLikeStageDirection("smiles\x00warmly"), false)
  assert.strictEqual(looksLikeStageDirection("smiles\nwarmly"), false)
  assert.strictEqual(looksLikeStageDirection("smiles\r\nquietly"), false)
  assert.strictEqual(looksLikeStageDirection("nods\x1bslowly"), false)
  assert.strictEqual(looksLikeStageDirection("sighs\x7fsoftly"), false)
})

it("looksLikeStageDirection rejects code/symbol expressions that merely contain stage-direction words", () => {
  assert.strictEqual(looksLikeStageDirection("smiles/quietly"), false)
  assert.strictEqual(looksLikeStageDirection("pause; softly"), false)
  assert.strictEqual(looksLikeStageDirection("point -> up"), false)
  assert.strictEqual(looksLikeStageDirection("look = away"), false)
  assert.strictEqual(looksLikeStageDirection("smiles(warmly)"), false)
  assert.strictEqual(looksLikeStageDirection("smiles @#$ softly"), false)
  assert.strictEqual(looksLikeStageDirection("nods && quietly"), false)
  assert.strictEqual(looksLikeStageDirection("smiles?"), false)
})

it("looksLikeStageDirection still accepts clean stage directions with simple punctuation", () => {
  assert.strictEqual(looksLikeStageDirection("smiles"), true)
  assert.strictEqual(looksLikeStageDirection("  smiles   warmly  "), true)
  assert.strictEqual(looksLikeStageDirection("smiles, warmly"), true)
  assert.strictEqual(looksLikeStageDirection("sighs softly..."), true)
  assert.strictEqual(looksLikeStageDirection("nods quietly!"), true)
  assert.strictEqual(looksLikeStageDirection("waves happily."), true)
})
