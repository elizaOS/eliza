import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, it } from "@effect/vitest"
import { loadPersistedState } from "../src/account/backend-shared.ts"

it("reports a non-object persisted state file as corrupt instead of empty (spec/signal/account.md, \"Restoring on restart, revocation and sign-out maintain session durability and wipe secrets cleanly\")", async () => {
  const dir = mkdtempSync(join(tmpdir(), "signal-state-"))
  try {
    for (const contents of ["[]", "42", "\"state\"", "null"]) {
      const stateFile = join(dir, "state.json")
      writeFileSync(stateFile, contents)
      const failure = await loadPersistedState({ stateFile }).then(
        () => undefined,
        (error: unknown) => error,
      )
      assert.strictEqual(
        typeof failure === "object" && failure !== null && "code" in failure
          ? (failure as { code?: unknown }).code
          : undefined,
        "STORE_CORRUPT",
      )
    }
    const okFile = join(dir, "ok.json")
    writeFileSync(okFile, "{\"chats\":[]}")
    assert.deepStrictEqual(await loadPersistedState({ stateFile: okFile }), { chats: [] })
    assert.strictEqual(await loadPersistedState({ stateFile: join(dir, "missing.json") }), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
