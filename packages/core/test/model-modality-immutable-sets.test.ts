// spec/core/execution.md, "Story: Settle an action before publishing its callback"
import { assert, it } from "@effect/vitest"
import {
  LLM_MODE_OVERRIDE_MODEL_TYPES,
  PII_SWAP_SKIP_MODEL_TYPES,
  SECRET_SWAP_SKIP_MODEL_TYPES,
} from "../src/runtime/model-modality.vibe"
import { ModelType } from "../src/types/model.vibe"

it("SECRET_SWAP_SKIP_MODEL_TYPES, PII_SWAP_SKIP_MODEL_TYPES, and LLM_MODE_OVERRIDE_MODEL_TYPES are frozen immutable ReadonlySet views", () => {
  for (const set of [
    SECRET_SWAP_SKIP_MODEL_TYPES,
    PII_SWAP_SKIP_MODEL_TYPES,
    LLM_MODE_OVERRIDE_MODEL_TYPES,
  ]) {
    assert.strictEqual(Object.isFrozen(set), true)
    assert.strictEqual("add" in set, false)
    assert.strictEqual("delete" in set, false)
    assert.strictEqual("clear" in set, false)
  }
})

it("cannot poison SECRET_SWAP_SKIP_MODEL_TYPES or PII_SWAP_SKIP_MODEL_TYPES to bypass redaction for text LLMs", () => {
  assert.strictEqual(SECRET_SWAP_SKIP_MODEL_TYPES.has(ModelType.TEXT_LARGE), false)
  assert.strictEqual(PII_SWAP_SKIP_MODEL_TYPES.has(ModelType.TEXT_LARGE), false)
  assert.strictEqual(SECRET_SWAP_SKIP_MODEL_TYPES.has(ModelType.AUDIO), true)
  assert.strictEqual(PII_SWAP_SKIP_MODEL_TYPES.has(ModelType.PII_SCRUB), true)
  assert.strictEqual(LLM_MODE_OVERRIDE_MODEL_TYPES.has(ModelType.TEXT_LARGE), true)
  assert.strictEqual(LLM_MODE_OVERRIDE_MODEL_TYPES.has(ModelType.AUDIO), false)
  assert.throws(() => {
    ;(SECRET_SWAP_SKIP_MODEL_TYPES as unknown as Set<string>).add(ModelType.TEXT_LARGE)
  }, TypeError)
  assert.throws(() => {
    ;(PII_SWAP_SKIP_MODEL_TYPES as unknown as Set<string>).clear()
  }, TypeError)
})

it("immutable model-type sets preserve size, iteration, entries, keys, values, and forEach", () => {
  assert.strictEqual(SECRET_SWAP_SKIP_MODEL_TYPES.size, 3)
  assert.deepStrictEqual([...SECRET_SWAP_SKIP_MODEL_TYPES], [
    ModelType.TRANSCRIPTION,
    ModelType.AUDIO,
    ModelType.VIDEO,
  ])
  assert.deepStrictEqual([...SECRET_SWAP_SKIP_MODEL_TYPES.keys()], [
    ModelType.TRANSCRIPTION,
    ModelType.AUDIO,
    ModelType.VIDEO,
  ])
  assert.deepStrictEqual([...SECRET_SWAP_SKIP_MODEL_TYPES.values()], [
    ModelType.TRANSCRIPTION,
    ModelType.AUDIO,
    ModelType.VIDEO,
  ])
  assert.deepStrictEqual([...SECRET_SWAP_SKIP_MODEL_TYPES.entries()], [
    [ModelType.TRANSCRIPTION, ModelType.TRANSCRIPTION],
    [ModelType.AUDIO, ModelType.AUDIO],
    [ModelType.VIDEO, ModelType.VIDEO],
  ])
  const seen: string[] = []
  SECRET_SWAP_SKIP_MODEL_TYPES.forEach((v, v2, s) => {
    assert.strictEqual(v, v2)
    assert.strictEqual(s, SECRET_SWAP_SKIP_MODEL_TYPES)
    seen.push(v)
  })
  assert.strictEqual(seen.length, 3)
})
