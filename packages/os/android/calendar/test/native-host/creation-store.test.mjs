// spec/calendar/screen/editor.md, "Story: Never create an event twice"; spec/calendar/screen/editor.md, "While a create is in doubt its form waits; checking the phone's receipts finds it or not"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { json, providerSources, runtime, source, tests } from "./support.mjs";

test('calendar creation journal settles definite failures and dismissed unknowns without replay (spec/calendar/screen/editor.md, "Story: Never create an event twice")', {
  skip: !json && "Pinned JVM JSON dependency unavailable",
}, () => {
  const temporary = mkdtempSync(join(tmpdir(), "calendar-creation-store-"));
  const binary = (name) =>
    process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", name) : name;
  try {
    execFileSync(
      binary("javac"),
      [
        "--release",
        "11",
        "-cp",
        json,
        "-d",
        temporary,
        join(source, "CalendarConfiguration.java"),
        join(source, "CalendarCreationStore.java"),
        ...providerSources,
        ...[
          "content/Context.java",
          "content/Intent.java",
          "content/SharedPreferences.java",
          "content/pm/ActivityInfo.java",
          "content/pm/PackageManager.java",
          "content/pm/ResolveInfo.java",
          "net/Uri.java",
        ].map((name) => join(runtime, name)),
        ...[
          "android/provider/CalendarContract.java",
          "com/getcapacitor/JSArray.java",
          "com/getcapacitor/JSObject.java",
          "CalendarCreationStoreTest.java",
        ].map((name) => join(tests, "creation-store", name)),
      ],
      { timeout: 60000, stdio: "pipe" },
    );
    const output = execFileSync(
      binary("java"),
      [
        "-cp",
        `${temporary}:${json}`,
        "ai.eliza.plugins.calendar.CalendarCreationStoreTest",
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.match(output, /^PASS calendar creation journal:/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
