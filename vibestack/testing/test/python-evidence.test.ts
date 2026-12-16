import { describe, expect, it } from "vitest";
import { scanPythonTestDefs } from "../python-evidence.ts";

function active(...lines: string[]) {
  return scanPythonTestDefs(lines).filter((span) => !span.inactive).map((span) => span.name);
}

describe("Python story evidence", () => {
  it("excludes fixtures, disabled scopes and skips after setup, keeping real siblings", () => {
    expect(active(
      "import pytest",
      "@pytest.fixture",
      "def test_db(): return db()",
      "def test_skip():",
      "    setup()",
      "    pytest.skip('unsupported')",
      "class TestOff:",
      "    def test_case(self): assert work()",
      "    __test__ = False",
      "def test_disabled(): assert work()",
      "test_disabled.__test__ = False",
      "if False:",
      "    def test_unreachable(): assert work()",
      "def test_conditional():",
      "    if unavailable():",
      "        pytest.skip('offline')",
      "    assert work()",
      "def test_good(): assert work()",
    )).toEqual(["test_conditional", "test_good"]);
  });

  it("keeps the tests around an f-string whose nested string uses its own quote", () => {
    expect(active(
      "def test_label():",
      '    assert f"{labels["#"]}" == "ready"',
      "def test_next(): assert work()",
    )).toEqual(["test_label", "test_next"]);
  });

  it("keeps the tests around a plain string concatenated after a nested f-string", () => {
    expect(active(
      "def test_label():",
      "    assert f\"{f'x''{'}\" == \"x{\"",
      "def test_next(): assert work()",
    )).toEqual(["test_label", "test_next"]);
  });

  it("respects imported aliases and module or class marks even after an active definition", () => {
    expect(active(
      "import pytest as pt",
      "from pytest import fixture as resource",
      "@resource()",
      "def test_store(): return store()",
      "@pt.mark.skip",
      "def test_disabled(): assert work()",
      "class TestTasks:",
      "    def test_disabled(self): assert work()",
      "    pytestmark = [pt.mark.network, pt.mark.skipif(True, reason='not ready')]",
      "@pt.mark.parametrize('x', [1, pt.param(2, marks=[pt.mark.skip])])",
      "def test_partial(x): assert work(x)",
      "@pt.mark.xfail(condition=False)",
      "def test_ok(): assert work()",
    )).toEqual(["test_partial", "test_ok"]);
    expect(active(
      "import pytest",
      "def test_disabled(): assert work()",
      "pytestmark = [pytest.mark.network, pytest.mark.skip(reason='not ready')]",
    )).toEqual([]);
  });
});
