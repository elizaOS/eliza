import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, json, providerSources, source, tests } from "./support.mjs";

function readThroughJvm(main, sources) {
  const temporary = mkdtempSync(join(tmpdir(), "shared-calendar-window-"));
  const binary = (name) =>
    process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", name) : name;
  try {
    execFileSync(
      binary("javac"),
      ["--release", "11", "-cp", json, "-d", temporary, ...sources],
      { timeout: 60000, stdio: "pipe" },
    );
    return execFileSync(
      binary("java"),
      ["-cp", `${temporary}:${json}`, `ai.eliza.plugins.calendar.read.${main}`],
      { encoding: "utf8", timeout: 30000 },
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const fixtures = join(tests, "read-window");
const dependencies = [
  ...providerSources,
  join(fixtures, "android/net/Uri.java"),
  join(fixtures, "android/provider/CalendarContract.java"),
];
const options = { skip: !json && "Pinned JVM JSON dependency unavailable" };

test(
  `shared Calendar range preserves complete reads and reports an explicit host bound (spec/calendar/screen/index.md, "Story: See my days"; spec/calendar/screen/index.md, "A read the phone cut short, or Google gave only in part, is shown as limited, never as complete")`,
  options,
  () => {
    const output = readThroughJvm("CalendarReadWindowTest", [
      join(source, "CalendarConfiguration.java"),
      join(source, "read/CalendarReadAccess.java"),
      ...dependencies,
      join(fixtures, "android/content/Intent.java"),
      join(fixtures, "CalendarReadWindowTest.java"),
    ]);
    assert.match(output, /^PASS shared Calendar window:/);
  },
);

test(
  `selected workflow Calendar reads preserve timed bounds and the reviewed civil days (spec/calendar/screen/sharing.md, "Story: Let a reviewed step read my phone's calendars for the range I approved"; spec/calendar/screen/sharing.md, "An event is in the range when its time overlaps it; one without length when it begins inside")`,
  options,
  () => {
    const output = readThroughJvm("SelectedCalendarReaderTest", [
      join(source, "read/CalendarSourceIdentity.java"),
      join(source, "read/SelectedCalendarReader.java"),
      ...dependencies,
      join(fixtures, "SelectedCalendarReaderTest.java"),
    ]);
    assert.match(output, /^PASS selected Calendar reader:/);
  },
);
