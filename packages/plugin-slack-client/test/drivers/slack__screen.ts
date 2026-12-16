// spec/slack/screen.md, "Story: Browse my Slack workspaces from the device"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/slack__screen.conformance.ts"
import type { Event, SlackScreen, SlackScreenEffect } from "../../gen/slack__screen.ts"
import { SlackScreenMachine, slackScreenMachine } from "../../src/index.vibe"

interface ScreenInstance {
  readonly machine: SlackScreenMachine.Shape
  lastOutput: readonly SlackScreenEffect[]
}

const instances = new Map<string, ScreenInstance>()

async function getOrCreate(key: string): Promise<ScreenInstance> {
  const existing = instances.get(key)
  if (existing !== undefined) return existing
  const machine = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* SlackScreenMachine
      }),
      slackScreenMachine(),
    ),
  )
  const created: ScreenInstance = { machine, lastOutput: [] }
  instances.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    instances.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const instance = await getOrCreate(key)
    instance.lastOutput = []
    return Effect.runPromise(
      instance.machine.send(event).pipe(
        Effect.map((step) => {
          instance.lastOutput = step.out
          return "accepted" as const
        }),
        Effect.catch(() => Effect.succeed("refused" as const)),
      ),
    )
  },
  async observe(key: string): Promise<SlackScreen> {
    return Effect.runPromise((await getOrCreate(key)).machine.get())
  },
  observeOutput(key: string): Promise<readonly SlackScreenEffect[]> {
    return Promise.resolve(instances.get(key)?.lastOutput ?? [])
  },
}

export const options: Options = { keys: ["a", "b"] }
