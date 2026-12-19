import { expect, test } from "vitest"
import { safePath } from "../tree.ts"

test("no spelling of a path out of the worktree is safe", () => {
  for (const file of ["src/index.ts", "a..b/c.ts", ".github/workflows/ci.yml"]) expect(safePath(file)).toBe(true)
  for (const file of ["../evil", "..\\evil", "src\\..\\..\\evil", "C:\\evil", "C:/evil", ".GIT/config", "src/.Git/hooks/pre-commit", "/evil", "src//index.ts"])
    expect(safePath(file)).toBe(false)
})
