// spec/os/update/updater.md, "Story: Install a verified update once"
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PACKAGE = path.resolve(import.meta.dirname, "../..");
const UPDATER = "aosp/system-updater";
const RUNNER = `${UPDATER}/host/ai/eliza/systemupdater/UpdateRunner.java`;
const OWNER_STORE = `${UPDATER}/host/ai/eliza/systemupdater/OwnerResolutionStore.java`;
const ATOMIC_FILE = "test/drivers/java/media-checks/android-stubs/android/util/AtomicFile.java";
const production = (name: string) => `${UPDATER}/src/ai/eliza/systemupdater/${name}.java`;
const fixture = (name: string) => `test/fixtures/system-updater/${name}.java`;
const PORTS = ["android/os/Build", "android/os/RecoverySystem", "android/os/ParcelFileDescriptor",
  "android/content/res/AssetFileDescriptor", "android/system/ErrnoException", "android/system/OsConstants", "android/system/Os"].map(fixture);
const TRUST_STORE = 'new ZipFile("/system/etc/security/otacerts.zip")';
const STORAGE = "ai.eliza.systemupdater.StorageReplay";
const SCRATCH = "ai.eliza.systemupdater.ScratchReplay";
const HELD = "ai.eliza.systemupdater.HeldVerificationReplay";
const VERIFIER = "ai.eliza.systemupdater.PackageVerifierReplay";

type SystemUpdateHost = "runner-failure" | "held-verification" | "package-verifier";
export const SYSTEM_UPDATE_HOSTS: readonly SystemUpdateHost[] = ["runner-failure", "held-verification", "package-verifier"];

interface Assembly {
  readonly generated: Readonly<Record<string, string>>;
  readonly sources: readonly string[];
  readonly fixtures: readonly string[];
  readonly orgJson: boolean;
}

const read = (file: string) => readFileSync(path.join(PACKAGE, file), "utf8");
export const tool = (name: "java" | "javac" | "keytool") => process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", name) : name;

function shaped(file: string, source: string, shapes: readonly (string | RegExp)[]): string {
  for (const shape of shapes) {
    if (typeof shape === "string" ? !source.includes(shape) : !shape.test(source))
      throw new Error(`${file} no longer has the shape the system update host replay exercises: ${String(shape)}`);
  }
  return source;
}

function members(file: string, source: string, signatures: readonly string[]): string {
  return signatures.map((signature) => {
    const start = source.indexOf(`\n    ${signature}`);
    const end = start < 0 ? -1 : source.indexOf("\n    }", start + 1);
    if (end < 0) throw new Error(`${file} no longer declares ${signature}`);
    return source.slice(start + 1, end + "\n    }".length);
  }).join("\n");
}

function runnerFailure(): Assembly {
  const runner = shaped(RUNNER, read(RUNNER), [
    "run.verifying = unapplied;\n            VerifiedPayload payload = PackageVerifier.verify(",
    "catch (Exception error) { failure(run, error); }",
    /if \(!current\.targetBuild\.equals\(candidate\.fingerprint\)\s+\|\| !current\.packageSha256\.equals\(candidate\.sha256\)\) \{[^}]+return;\s+\}\s+boolean unapplied = current\.isUnapplied\(\);\s+Path scratch = unapplied\s+\? PackageVerifier\.reclaimExtractionScratch\(directory\.toPath\(\)\) : null;[\s\S]*?channel\.download\(candidate, directory\);[\s\S]*?run\.verifying = unapplied;[\s\S]*?PackageVerifier\.verify\([\s\S]*?R\.string\.os_update_ota_certificate\), scratch\);/,
  ]);
  shaped(production("PackageVerifier"), read(production("PackageVerifier")), [
    /hasRetainedPayload\(destination\);\s+if \(!retained && scratch == null\) throw new IOException\([^)]*\);\s+requirePayloadSpace\(outputDirectory, destination, size\);[\s\S]*?createExtractionScratch\(scratch\);/,
  ]);
  const fixtures = [fixture("ai/eliza/systemupdater/StorageReplay"), fixture("ai/eliza/systemupdater/ScratchReplay")];
  return {
    generated: {
      "UpdateRunner.java": `package ai.eliza.systemupdater;
import java.security.GeneralSecurityException;
import static ai.eliza.systemupdater.StorageReplay.*;
final class UpdateRunner {
    final Context context;
    final Handler main;
    Run active;
    UpdateRunner(Context context) { this.context = context; main = new Handler(context); }
    static void status(Context context, String message) { context.message = message; }
    void report(Run run, Exception error) { failure(run, error); }
${members(RUNNER, runner, ["synchronized boolean stop(", "private void failure(", "private synchronized void finish("])}
}
`,
    },
    sources: [...PORTS, production("PackageVerifier"), production("VerifiedPayload"), production("UpdateJournal"), ...fixtures],
    fixtures,
    orgJson: false,
  };
}

function heldVerification(): Assembly {
  const runner = read(RUNNER);
  const start = runner.indexOf("\n            if (current.phase == UpdateJournal.Phase.UNKNOWN");
  const end = start < 0 ? -1 : runner.indexOf("\n            if (current.phase != UpdateJournal.Phase.VERIFIED", start);
  if (end < 0) throw new Error(`${RUNNER} no longer has the verification and restart dispatch the held replay exercises`);
  const dispatch = shaped(RUNNER, runner.slice(start + 1, end + 1), [
    /^ {12}if \(current\.phase == UpdateJournal\.Phase\.UNKNOWN[\s\S]*?\n {12}\}\n {12}UpdateCache\.reclaim\(directory, current\);\n {12}UpdateChannel channel = channel\(\);\n {12}UpdateChannel\.Candidate candidate;\n {12}try \{\n {16}candidate = channel\.discover\(\);[\s\S]*?current\.cancelUnapplied\(\);[\s\S]*?\n {12}\}\n {12}UpdateCache\.reclaim\(directory, current\);\n {12}if \(candidate == null\) \{/,
    /PackageVerifier\.verify\([\s\S]*if \(current\.phase == UpdateJournal\.Phase\.REBOOT_READY\) \{\s+rebootIfAllowed\(run, store, channel, candidate\); return;/,
  ]);
  const verifier = shaped(production("PackageVerifier"), read(production("PackageVerifier")), [TRUST_STORE]);
  const engine = production("EngineInstaller");
  const fixtures = [fixture("ai/eliza/systemupdater/HeldVerificationReplay")];
  return {
    generated: {
      "UpdateRunner.java": `package ai.eliza.systemupdater;
import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import static ai.eliza.systemupdater.HeldVerificationReplay.*;
final class UpdateRunner {
    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private Run active;
    private UpdateChannel offered;
    UpdateRunner(Context context) { this.context = context; }
    static void status(Context context, String message) { context.status = message; }
    private UpdateChannel channel() { return offered; }
    private boolean installAllowed() { return context.eligible; }
    private OwnerResolution.Device resolutionDevice() throws IOException { throw new AssertionError("Owner decisions are outside the held replay"); }
    private static boolean usable(OwnerResolutionStore.Pending pending, UpdateJournal current, OwnerResolution.Device device) { throw new AssertionError("Owner decisions are outside the held replay"); }
    private boolean signed(OwnerResolution challenge, byte[] signature) throws GeneralSecurityException { throw new AssertionError("Owner decisions are outside the held replay"); }
    void attemptFinish(JournalStore store, OwnerResolutionStore owners, OwnerResolution command) throws IOException {
        requestRestart(active = new Run(context), store, owners, command);
    }
    void replay(JournalStore store, UpdateChannel offered) {
        this.offered = offered;
        Run run = active = new Run(context);
        File directory = context.getFilesDir();
        OwnerResolutionStore owner = new OwnerResolutionStore(directory);
        try {
            UpdateJournal current = store.read();
${dispatch}            throw new AssertionError("A held candidate reached the apply dispatch");
        } catch (Exception failure) { failure(run, failure); }
    }
${members(RUNNER, runner, ["private boolean resolveApplied(", "private void rebootIfAllowed(", "private void requestRestart(", "private static String heldOfferStatus(", "private void heldOfferUnavailable(", "private static boolean same(", "private static OwnerResolution.Offer ownerOffer(", "private void failure(", "private synchronized void finish("])}
}
`,
      "EngineInstaller.java": `package ai.eliza.systemupdater;
import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import static ai.eliza.systemupdater.HeldVerificationReplay.*;
final class EngineInstaller {
${members(engine, read(engine), ["static int observeStatus("])}
}
`,
      "PackageVerifier.java": verifier.replace(TRUST_STORE, 'new ZipFile(System.getProperty("fixture.otacerts"))'),
    },
    sources: [...PORTS, ATOMIC_FILE, production("UpdateJournal"), production("VerifiedPayload"), production("JournalStore"),
      production("OwnerResolution"), production("UpdateCache"), OWNER_STORE, ...fixtures],
    fixtures,
    orgJson: true,
  };
}

function packageVerifier(): Assembly {
  const verifier = shaped(production("PackageVerifier"), read(production("PackageVerifier")), [
    TRUST_STORE,
    "requireCompatibleBuildFlavor(Build.FINGERPRINT, Build.TYPE, Build.TAGS, expectedFingerprint);",
  ]);
  const fixtures = [fixture("ai/eliza/systemupdater/PackageVerifierReplay")];
  return {
    generated: {
      "PackageVerifier.java": verifier.replace(TRUST_STORE, 'new ZipFile(System.getProperty("fixture.otacerts"))'),
    },
    sources: [...PORTS, production("VerifiedPayload"), ...fixtures],
    fixtures,
    orgJson: false,
  };
}

const assemble = (host: SystemUpdateHost): Assembly => {
  switch (host) {
    case "runner-failure": return runnerFailure();
    case "held-verification": return heldVerification();
    case "package-verifier": return packageVerifier();
  }
};

interface CompiledHost {
  readonly classpath: string;
  readonly fixtures: readonly string[];
}

export async function compileSystemUpdateHost(host: SystemUpdateHost, work: string, orgJson: () => Promise<string>): Promise<CompiledHost> {
  const { generated, sources, fixtures, orgJson: needsOrgJson } = assemble(host);
  const dependencies = needsOrgJson ? [await orgJson()] : [];
  const assembled = path.join(work, "assembled");
  const classes = path.join(work, "classes");
  mkdirSync(assembled, { recursive: true });
  mkdirSync(classes, { recursive: true });
  const files = Object.entries(generated).map(([name, text]) => {
    const file = path.join(assembled, name);
    writeFileSync(file, text);
    return file;
  });
  try {
    execFileSync(tool("javac"), ["--release", "21", "-encoding", "UTF-8", "-nowarn", "-d", classes,
      "-classpath", [classes, ...dependencies].join(path.delimiter), ...files, ...sources.map((source) => path.join(PACKAGE, source))],
      { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error && Buffer.isBuffer(error.stderr) ? error.stderr.toString("utf8") : "";
    throw new Error(`javac could not compile the ${host} system update host:\n${stderr || String(error)}`, { cause: error });
  }
  return { classpath: [classes, ...dependencies].join(path.delimiter), fixtures: fixtures.map((source) => path.join(PACKAGE, source)) };
}

function java(classpath: string, main: string, args: readonly string[], status = 0): string {
  const result = spawnSync(tool("java"), ["-cp", classpath, main, ...args], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== status)
    throw new Error(`${main} ${args.join(" ")} ended with ${result.status ?? result.signal}, expected ${status}:\n${result.stdout}${result.stderr}${result.error ?? ""}`);
  return result.stdout.trim();
}

type Row = Readonly<Record<string, unknown>>;

function row(main: string, line: string, keys: readonly string[]): Row {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${main} printed ${line}, not a JSON object`);
  const fields: Row = Object.fromEntries(Object.entries(value));
  const extra = Object.keys(fields).filter((key) => !keys.includes(key));
  const missing = keys.filter((key) => !Object.hasOwn(fields, key));
  if (extra.length > 0 || missing.length > 0)
    throw new Error(`${main} printed ${line} with unexpected fields [${extra.join(", ")}] and missing fields [${missing.join(", ")}]`);
  return fields;
}

function text(main: string, fields: Row, key: string): string {
  const value = fields[key];
  if (typeof value !== "string") throw new Error(`${main} printed a non-string ${key}: ${JSON.stringify(value)}`);
  return value;
}

function count(main: string, fields: Row, key: string): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${main} printed a non-count ${key}: ${JSON.stringify(value)}`);
  return value;
}

function flag(main: string, fields: Row, key: string): boolean {
  const value = fields[key];
  if (typeof value !== "boolean") throw new Error(`${main} printed a non-boolean ${key}: ${JSON.stringify(value)}`);
  return value;
}

const lines = <A>(main: string, output: string, parse: (main: string, line: string) => A): A[] =>
  output.split("\n").filter(Boolean).map((line) => parse(main, line));

async function withWork<A>(prefix: string, use: (work: string) => Promise<A>): Promise<A> {
  const work = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  try {
    return await use(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const fresh = (parent: string, name: string) => {
  const directory = path.join(parent, name);
  mkdirSync(directory);
  return directory;
};

export interface StorageRow {
  readonly case: string;
  readonly action: string;
  readonly phase: string;
  readonly active: boolean;
  readonly journalWrites: number;
  readonly finishes: number;
  readonly scheduleCalls: number;
  readonly status: string;
}

function parseStorageRow(main: string, line: string): StorageRow {
  const fields = row(main, line, ["case", "action", "phase", "active", "journalWrites", "finishes", "scheduleCalls", "status"]);
  return {
    case: text(main, fields, "case"),
    action: text(main, fields, "action"),
    phase: text(main, fields, "phase"),
    active: flag(main, fields, "active"),
    journalWrites: count(main, fields, "journalWrites"),
    finishes: count(main, fields, "finishes"),
    scheduleCalls: count(main, fields, "scheduleCalls"),
    status: text(main, fields, "status"),
  };
}

interface ScratchFailure {
  readonly operation: string;
  readonly errno?: number;
  readonly initialPhase: string;
  readonly phase: string;
  readonly journalWrites: number;
  readonly retryPublished: boolean;
  readonly payloadSyncs: number;
}

type ScratchOutcome = Omit<ScratchFailure, "operation" | "errno">;

function parseScratchOutcome(line: string): ScratchOutcome {
  const fields = row(SCRATCH, line, ["initialPhase", "phase", "journalWrites", "retryPublished", "payloadSyncs"]);
  return {
    initialPhase: text(SCRATCH, fields, "initialPhase"),
    phase: text(SCRATCH, fields, "phase"),
    journalWrites: count(SCRATCH, fields, "journalWrites"),
    retryPublished: flag(SCRATCH, fields, "retryPublished"),
    payloadSyncs: count(SCRATCH, fields, "payloadSyncs"),
  };
}

export const SCRATCH_SLOT = "pre-apply-payload-scratch-v1";
export const SCRATCH_KEPT = "keep these bytes";
const SCRATCH_HELD_PAYLOAD = `${"b".repeat(64)}.payload`;
const SCRATCH_PROTECTED = ["payload-untracked.partial", SCRATCH_HELD_PAYLOAD, `${"b".repeat(64)}.zip`];
const SCRATCH_FAULTS: readonly (readonly [string, number])[] = [
  [`mkdir:${SCRATCH_SLOT}`, 28],
  ["open:owner", 28],
  ["open:payload.partial", 122],
  [`fsync:${SCRATCH_SLOT}`, 28],
  ["write:payload.partial", 28],
  ["write:payload.partial", 5],
  ["fsync:payload.partial", 122],
];

const inventory = (directory: string) =>
  Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(path.join(directory, name), "utf8")]));

function scratchTrace(classpath: string, work: string) {
  const replay = (directory: string, mode: string, status = 0) => java(classpath, SCRATCH, [directory, mode], status);
  const faults: ScratchFailure[] = SCRATCH_FAULTS.map(([operation, errno], index) =>
    ({ operation, errno, ...parseScratchOutcome(replay(fresh(work, `fault-${index}`), `fault:${operation}:${errno}`)) }));
  const interruptions: ScratchFailure[] = ["write", "fsync"].map((operation) =>
    ({ operation, ...parseScratchOutcome(replay(fresh(work, `interrupt-${operation}`), `interrupt:${operation}`)) }));
  const owned = fresh(work, "owned");
  const untracked = fresh(work, "untracked");
  const slot = path.join(owned, SCRATCH_SLOT);
  for (const name of SCRATCH_PROTECTED) writeFileSync(path.join(owned, name), SCRATCH_KEPT);
  mkdirSync(slot);
  const crashes = [0, 1].map(() => {
    replay(owned, "cut", 73);
    replay(untracked, "untracked-cut", 73);
    return {
      slot: readdirSync(slot).sort(),
      partialBytes: statSync(path.join(slot, "payload.partial")).size,
      published: existsSync(path.join(owned, "candidate.payload")),
    };
  });
  const untrackedPartials = readdirSync(untracked).filter((name) => /^payload-.*\.partial$/.test(name)).length;
  const publish = { said: replay(owned, "publish"), slot: readdirSync(slot), bytes: statSync(path.join(owned, "candidate.payload")).size };
  const unknownSlot = path.join(fresh(work, "unknown"), SCRATCH_SLOT);
  const unknownPartial = path.join(unknownSlot, "payload.partial");
  const refuse = () => ({ said: replay(path.dirname(unknownSlot), "refuse"), entries: inventory(unknownSlot) });
  mkdirSync(unknownSlot);
  writeFileSync(unknownPartial, SCRATCH_KEPT);
  const unowned = refuse();
  rmSync(unknownPartial);
  writeFileSync(path.join(unknownSlot, "owner"), "");
  symlinkSync(path.join(owned, SCRATCH_HELD_PAYLOAD), unknownPartial);
  const linked = refuse();
  rmSync(unknownPartial);
  writeFileSync(unknownPartial, SCRATCH_KEPT);
  writeFileSync(path.join(unknownSlot, "unrelated"), SCRATCH_KEPT);
  const unrelated = refuse();
  const dangling = path.join(fresh(work, "dangling-final"), "candidate.payload");
  symlinkSync("absent", dangling);
  const danglingFinal = { said: replay(path.dirname(dangling), "refuse-final"), link: readlinkSync(dangling) };
  return {
    faults,
    interruptions,
    crashes,
    untrackedPartials,
    publish,
    refusals: [unowned, linked, unrelated],
    dangling: danglingFinal,
    preserved: SCRATCH_PROTECTED.map((name) => readFileSync(path.join(owned, name), "utf8")),
  };
}

type ScratchTrace = ReturnType<typeof scratchTrace>;

export function replayRunnerFailure(orgJson: () => Promise<string>): Promise<{ readonly storage: readonly StorageRow[]; readonly scratch: ScratchTrace }> {
  return withWork("system-update-runner-failure-", async (work) => {
    const { classpath } = await compileSystemUpdateHost("runner-failure", work, orgJson);
    const storage = lines(STORAGE, java(classpath, STORAGE, [fresh(work, "storage")]), parseStorageRow);
    return { storage, scratch: scratchTrace(classpath, fresh(work, "scratch")) };
  });
}

interface HeldOutcome {
  readonly case: string;
  readonly phase: string;
  readonly engineBinds: number;
  readonly reboots: number;
  readonly schedules: number;
  readonly offerReads: number;
  readonly reclaimed: boolean;
  readonly status: string;
}

function parseHeldOutcome(main: string, line: string): HeldOutcome {
  const fields = row(main, line, ["case", "phase", "engineBinds", "reboots", "schedules", "offerReads", "reclaimed", "status"]);
  return {
    case: text(main, fields, "case"),
    phase: text(main, fields, "phase"),
    engineBinds: count(main, fields, "engineBinds"),
    reboots: count(main, fields, "reboots"),
    schedules: count(main, fields, "schedules"),
    offerReads: count(main, fields, "offerReads"),
    reclaimed: flag(main, fields, "reclaimed"),
    status: text(main, fields, "status"),
  };
}

function certificate(work: string, alias: string): string {
  const keystore = path.join(work, `${alias}.p12`);
  const exported = path.join(work, `${alias}.x509`);
  execFileSync(tool("keytool"), ["-genkeypair", "-alias", alias, "-keyalg", "RSA", "-storetype", "PKCS12", "-keystore", keystore,
    "-storepass", "fixture-pass", "-dname", `CN=${alias}`, "-validity", "2", "-noprompt"], { stdio: ["ignore", "ignore", "pipe"] });
  execFileSync(tool("keytool"), ["-exportcert", "-alias", alias, "-keystore", keystore, "-storepass", "fixture-pass", "-file", exported],
    { stdio: ["ignore", "ignore", "pipe"] });
  rmSync(keystore);
  return exported;
}

export function replayHeldVerification(orgJson: () => Promise<string>): Promise<readonly HeldOutcome[]> {
  return withWork("system-update-held-", async (work) => {
    const { classpath } = await compileSystemUpdateHost("held-verification", work, orgJson);
    return lines(HELD, java(classpath, HELD, [fresh(work, "held"), certificate(work, "fixture"), certificate(work, "rotation")]), parseHeldOutcome);
  });
}

interface PackageVerifierOutcome {
  readonly case: string;
  readonly admitted: boolean;
  readonly payloadExtracted: boolean;
  readonly scratchClean: boolean;
  readonly error: string;
}

function parsePackageVerifierOutcome(main: string, line: string): PackageVerifierOutcome {
  const fields = row(main, line, ["case", "admitted", "payloadExtracted", "scratchClean", "error"]);
  return {
    case: text(main, fields, "case"),
    admitted: flag(main, fields, "admitted"),
    payloadExtracted: flag(main, fields, "payloadExtracted"),
    scratchClean: flag(main, fields, "scratchClean"),
    error: text(main, fields, "error"),
  };
}

export function replayPackageVerifier(orgJson: () => Promise<string>): Promise<readonly PackageVerifierOutcome[]> {
  return withWork("system-update-verifier-", async (work) => {
    const { classpath } = await compileSystemUpdateHost("package-verifier", work, orgJson);
    return lines(VERIFIER, java(classpath, VERIFIER, [fresh(work, "verifier"), certificate(work, "releasekey")]), parsePackageVerifierOutcome);
  });
}

export interface Observation {
  readonly case: string;
  readonly operation: string;
  readonly partialBytes: number;
  readonly partialSha256: string | null;
  readonly zipBytes: number;
  readonly zipSha256: string | null;
  readonly requests: number;
  readonly rangeRequests: number;
  readonly success: boolean | null;
}

export interface DownloadTrace {
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly prefixSha256: string;
  readonly observations: readonly Observation[];
}

interface CacheRetentionTrace {
  readonly schema: string;
  readonly passed: readonly string[];
  readonly failures: readonly string[];
}

const CHANNEL_REPLAY_SOURCES = [
  fixture("android/os/Build"),
  fixture("android/os/SystemClock"),
  ATOMIC_FILE,
  ...["JournalStore", "UpdateJournal", "OwnerResolution", "UpdateCache", "UpdateChannel"].map(production),
  OWNER_STORE,
  ...["DownloadReplay", "CacheRetentionReplay", "OwnerResolutionReplay"].map((name) => fixture(`ai/eliza/systemupdater/${name}`)),
];

async function runChannelReplay<A>(orgJson: () => Promise<string>, mainClass: string, prefix: string, dataDir: string, extra: readonly string[] = []): Promise<A> {
  const jar = await orgJson();
  const work = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  try {
    const classes = path.join(work, "classes");
    execFileSync(tool("javac"), ["--release", "21", "-encoding", "UTF-8", "-nowarn", "-d", classes, "-classpath", jar,
      ...CHANNEL_REPLAY_SOURCES.map((source) => path.join(PACKAGE, source))], { stdio: ["ignore", "ignore", "pipe"] });
    const keyStore = path.join(work, "tls.p12");
    execFileSync(tool("keytool"), ["-genkeypair", "-alias", "fixture", "-keyalg", "RSA", "-storetype", "PKCS12", "-keystore", keyStore,
      "-storepass", "fixture-pass", "-keypass", "fixture-pass", "-dname", "CN=localhost", "-ext", "SAN=dns:localhost,ip:127.0.0.1",
      "-validity", "2", "-noprompt"], { stdio: ["ignore", "ignore", "pipe"] });
    const trace = path.join(work, "trace.json");
    execFileSync(tool("java"), ["-cp", [classes, jar].join(path.delimiter), mainClass,
      path.join(work, dataDir), keyStore, trace, ...extra], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
    return JSON.parse(readFileSync(trace, "utf8")) as A;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function replayDownloads(orgJson: () => Promise<string>): Promise<DownloadTrace> {
  return runChannelReplay<DownloadTrace>(orgJson, "ai.eliza.systemupdater.DownloadReplay", "system-update-download-", "downloads");
}

export function replayCacheRetention(orgJson: () => Promise<string>): Promise<CacheRetentionTrace> {
  return runChannelReplay<CacheRetentionTrace>(orgJson, "ai.eliza.systemupdater.CacheRetentionReplay", "system-update-cache-", "cache");
}

export function ownerFixture() {
  const fixture = path.join(PACKAGE, "test/fixtures/system-updater/owner-resolution-finish.txt");
  return { fixture, bytes: readFileSync(fixture) };
}

export function replayOwnerResolution(orgJson: () => Promise<string>, fixture: string) {
  return runChannelReplay<unknown>(orgJson, "ai.eliza.systemupdater.OwnerResolutionReplay", "system-update-owner-", "owner", [fixture]);
}
