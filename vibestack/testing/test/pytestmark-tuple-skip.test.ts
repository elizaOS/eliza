import { expect, test } from "vitest";
import { scanPythonTestDefs } from "../python-evidence.ts";

test("a skip mark opening a pytestmark tuple disables the module's tests", () => {
  const spans = scanPythonTestDefs([
    "import pytest",
    "pytestmark = (pytest.mark.skip,)",
    "def test_disabled(): assert work()",
  ]);
  expect(spans.filter((span) => !span.inactive)).toEqual([]);
});

test("a network mark opening a pytestmark tuple keeps tests active", () => {
  const spans = scanPythonTestDefs([
    "import pytest",
    "pytestmark = (pytest.mark.network,)",
    "def test_good(): assert work()",
  ]);
  expect(spans.filter((span) => !span.inactive).map((span) => span.name)).toEqual(["test_good"]);
});
