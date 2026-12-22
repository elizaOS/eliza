import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { createService, defineService } from "../src/services.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"
import { Service, type ServiceTypeName } from "../src/types/service.vibe"

class DummyService extends Service {
  capabilityDescription = "dummy"
  async stop(): Promise<void> {}
}

describe("ServiceBuilder runtime callback and description guards", () => {
  it.live("rejects non-function start hooks as missing start function and ignores non-function stop/description values", () =>
    Effect.promise(async () => {
      const BadStart = createService("custom-svc")
        .withDescription(undefined as unknown as string)
        .withStart("not-a-fn" as unknown as (runtime: IAgentRuntime) => Promise<DummyService>)
        .withStop("not-a-fn" as unknown as () => Promise<void>)
        .build()

      const inst = new BadStart()
      expect(inst.capabilityDescription).toBe("")
      await expect(inst.stop()).resolves.toBeUndefined()
      await expect(BadStart.start({} as IAgentRuntime)).rejects.toThrow(
        "Start function not defined for service custom-svc",
      )

      const Good = defineService({
        serviceType: "defined-svc" as ServiceTypeName,
        description: null as unknown as string,
        start: async () => new DummyService(),
        stop: "not-a-fn" as unknown as () => Promise<void>,
      })
      const goodInst = new Good()
      expect(goodInst.capabilityDescription).toBe("")
      await expect(goodInst.stop()).resolves.toBeUndefined()
      await expect(Good.start({} as IAgentRuntime)).resolves.toBeInstanceOf(DummyService)
    }),
  )
})
