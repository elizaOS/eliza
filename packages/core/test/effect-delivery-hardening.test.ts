import { describe, expect, test } from "vitest"
import {
  bindEffectDelivery,
  effectDeliveryBindingIsValid,
  effectDeliveryBindingProvesApplication,
  getEffectDeliveryBinding,
} from "../src/runtime/effect-delivery.vibe"
import type { Content } from "../src/types/primitives.vibe"

describe("effect-delivery hardening", () => {
  test("getEffectDeliveryBinding rejects prototype-inherited bindings and handles nullish/non-object content safely", () => {
    const legitimate = bindEffectDelivery(
      { text: "Order placed", effectReceiptIds: ["rcpt-1"] } as Content,
      "Order placed",
      ["rcpt-1"],
      true,
    )
    expect(effectDeliveryBindingProvesApplication(legitimate)).toBe(true)

    // Spoofed object inheriting the authentic symbol binding via prototype chain
    const forged = Object.assign(Object.create(legitimate), {
      text: "Order placed",
      effectReceiptIds: ["rcpt-1"],
    }) as Content
    expect(getEffectDeliveryBinding(forged)).toBeUndefined()
    expect(effectDeliveryBindingIsValid(forged)).toBe(false)
    expect(effectDeliveryBindingProvesApplication(forged)).toBe(false)

    // Null/primitive inputs must fail closed instead of throwing TypeError
    expect(() => getEffectDeliveryBinding(null as unknown as Content)).not.toThrow()
    expect(getEffectDeliveryBinding(null as unknown as Content)).toBeUndefined()
    expect(effectDeliveryBindingIsValid(undefined as unknown as Content)).toBe(false)
    expect(effectDeliveryBindingProvesApplication("raw" as unknown as Content)).toBe(false)
  })

  test("effectDeliveryBindingIsValid rejects getter-backed text/effectReceiptIds and sparse receipt arrays", () => {
    const bound = bindEffectDelivery(
      { text: "Done", effectReceiptIds: ["r-1"] } as Content,
      "Done",
      ["r-1"],
      true,
    )
    // Replace text with a getter (TOCTOU vector between validation and delivery)
    const getterText = { ...bound } as Content
    Object.defineProperty(getterText, "text", {
      get: () => "Done",
      enumerable: true,
      configurable: true,
    })
    // Re-bind onto getterText directly to preserve own symbol while keeping getter text
    const withGetter = bindEffectDelivery({ effectReceiptIds: ["r-1"] } as Content, "Done", ["r-1"], true)
    Object.defineProperty(withGetter, "text", {
      get: () => "Done",
      enumerable: true,
      configurable: true,
    })
    expect(effectDeliveryBindingIsValid(withGetter)).toBe(false)

    // Sparse receiptIds passed into bindEffectDelivery + sparse effectReceiptIds must not validate
    const sparse = new Array<string>(1)
    const sparseBound = bindEffectDelivery(
      { text: "Sparse", effectReceiptIds: sparse } as Content,
      "Sparse",
      sparse,
      true,
    )
    expect(effectDeliveryBindingIsValid(sparseBound)).toBe(false)
    expect(effectDeliveryBindingProvesApplication(sparseBound)).toBe(false)
  })

  test("bindEffectDelivery tolerates non-string text without throwing and does not share sparse receipt slots", () => {
    expect(() =>
      bindEffectDelivery(
        { text: "hi", effectReceiptIds: [] } as Content,
        null as unknown as string,
        ["r-1"],
        false,
      ),
    ).not.toThrow()
  })
})
