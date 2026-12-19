import { expect, test } from "vitest"
import { attachQaProbes } from "../evidence.ts"

test("each emulator origin is asked once however its slash is spelled", async () => {
  const asked: string[] = []
  const page = { on: () => {}, url: () => "https://example.test/" }
  const fetchImpl = async (url: string) => {
    asked.push(url)
    return { ok: true, status: 200, json: async () => [] }
  }
  const probes = attachQaProbes(page as never, { fetchImpl: fetchImpl as never })
  const bundle = await probes.collect({
    emulatorOrigins: ["https://emu.test", "https://emu.test/", "https://other.test//"],
  })
  expect(asked).toEqual([
    "https://emu.test/__control/requests",
    "https://other.test/__control/requests",
  ])
  expect(bundle.emulatorRequests?.map((r) => r.origin)).toEqual(["https://emu.test", "https://other.test"])
})
