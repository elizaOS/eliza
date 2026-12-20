import { assert, it } from "@effect/vitest"
import { defaultPrivacySettings, disappearingTimerOr, mergePrivacySettings } from "../src/account/backend-shared.ts"

it("an invalid disappearing timer in a privacy payload keeps the current timer instead of switching it off", () => {
  const base = { ...defaultPrivacySettings(), defaultDisappearingSeconds: 3600 as const }
  assert.strictEqual(mergePrivacySettings({ defaultDisappearingSeconds: 123 }, base).defaultDisappearingSeconds, 3600)
  assert.strictEqual(mergePrivacySettings({ defaultDisappearingSeconds: -5 }, base).defaultDisappearingSeconds, 3600)
  assert.strictEqual(mergePrivacySettings({ defaultDisappearingSeconds: 30.5 }, base).defaultDisappearingSeconds, 3600)
  assert.strictEqual(mergePrivacySettings({}, base).defaultDisappearingSeconds, 3600)
  assert.strictEqual(mergePrivacySettings({ defaultDisappearingSeconds: 300 }, base).defaultDisappearingSeconds, 300)
  assert.strictEqual(mergePrivacySettings({ defaultDisappearingSeconds: 0 }, base).defaultDisappearingSeconds, 0)
  assert.strictEqual(disappearingTimerOr(undefined, 86400), 86400)
  assert.strictEqual(disappearingTimerOr(604800, 86400), 604800)
})
