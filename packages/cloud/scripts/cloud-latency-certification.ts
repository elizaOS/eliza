#!/usr/bin/env node
/**
 * Runs exact-SHA environment latency certification while retaining only bounded,
 * privacy-safe evidence. Raw Worker Tail bytes remain in a private temporary
 * directory that is removed on every success or failure path.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseProbeCase } from "./chat-latency.ts";
import {
  CloudflareTraceApiError,
  collectInferenceTraceEvidence,
} from "./cloudflare-inference-trace-evidence.ts";
import {
  AuthProbeHttpStatusError,
  inferenceAuthTailFailureCode,
  isCloudflarePlacement,
  sanitizeInferenceAuthTail,
  summarizeDeferredCacheWrites,
  waitForInferenceAuthTail,
} from "./inference-auth-latency.ts";
import {
  certificationTarget,
  readDeploymentPlacement,
  verifyCertificationSource,
  withVerifiedDeployment,
} from "./latency-certification-provenance.ts";

const STAGING_BASE_URL = "https://api-v3-staging.eliza.app";
const CEREBRAS_BASE_URL = "https://api.cerebras.ai";
const STAGING_WORKER = "eliza-cloud-v3-api-staging";
const EXPECTED_PAIRED_RECORDS = 44;
const SHA_PATTERN = /^[a-f0-9]{40}$/;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;

function sleep(durationMs) {
  return new Promise((resolvePromise) =>
    setTimeout(resolvePromise, durationMs),
  );
}

function parseJsonLines(text, label) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("record is not an object");
      }
      return value;
    } catch (cause) {
      // error-policy:J2 certification evidence must be complete JSONL; retain
      // the parser cause locally without echoing arbitrary record contents.
      throw new Error(`${label} record ${index + 1} is invalid JSON`, {
        cause,
      });
    }
  });
}

export function parseCertificationArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      environment: { type: "string", default: "staging" },
      "deploy-sha": { type: "string" },
      "output-dir": { type: "string" },
      "acknowledged-contract-digest": { type: "string", default: "" },
      "probe-case": { type: "string", default: "qwen-3.8-27b@high@max" },
      auth: { type: "boolean", default: false },
      suspended: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const target = certificationTarget(values.environment);
  if (
    target.environment === "production" &&
    (values.auth || values.suspended)
  ) {
    throw new Error("Auth cache probes are supported only in staging");
  }
  const deploySha = values["deploy-sha"]?.trim() ?? "";
  if (!SHA_PATTERN.test(deploySha)) {
    throw new Error("--deploy-sha must be a lowercase 40-character commit");
  }
  const outputDir = values["output-dir"]?.trim() ?? "";
  if (!outputDir) throw new Error("--output-dir is required");
  if (values.suspended && !values.auth) {
    throw new Error("--suspended requires --auth");
  }
  const probeCase = values["probe-case"];
  parseProbeCase(probeCase);
  return {
    deploySha,
    environment: target.environment,
    probeCase,
    outputDir: resolve(outputDir),
    acknowledgedContractDigest: values["acknowledged-contract-digest"],
    runAuth: values.auth,
    runSuspended: values.suspended,
  };
}

function requireSecret(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Required protected secret is missing: ${name}`);
  return value;
}

export function requirePairedSecrets(env) {
  return {
    directApiKey: requireSecret(env, "CEREBRAS_API_KEY"),
    gatewayApiKey: requireSecret(env, "ELIZAOS_CLOUD_API_KEY"),
  };
}

export function requireTraceSecrets(env) {
  return {
    cloudflareApiToken: requireSecret(env, "CLOUDFLARE_API_TOKEN"),
    cloudflareAccountId: requireSecret(env, "CLOUDFLARE_ACCOUNT_ID"),
  };
}

export function requireAuthSecrets(env, runSuspended = false) {
  const secrets = {
    apiKey: requireSecret(env, "ELIZAOS_CLOUD_API_KEY"),
    probeToken: requireSecret(env, "INFERENCE_AUTH_PROBE_TOKEN"),
    cloudflareApiToken: requireSecret(env, "CLOUDFLARE_API_TOKEN"),
    cloudflareAccountId: requireSecret(env, "CLOUDFLARE_ACCOUNT_ID"),
  };
  return runSuspended
    ? {
        ...secrets,
        suspendedApiKey: requireSecret(env, "ELIZA_STAGING_SUSPENDED_API_KEY"),
      }
    : secrets;
}

export async function verifyExactDeployment(
  deploySha,
  fetchImpl = fetch,
  environment = "staging",
) {
  const target = certificationTarget(environment);
  let response;
  try {
    response = await fetchImpl(`${target.baseUrl}/api/health`, {
      headers: { "user-agent": "eliza-cloud-latency-certification/1.0" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    // error-policy:J2 keep network details out of the workflow boundary while
    // preserving the local cause for a debugger.
    throw new Error("Deployment health request failed", { cause });
  }
  if (!response.ok) {
    throw new Error(`Deployment health returned HTTP ${response.status}`);
  }
  const body = await response.json();
  if (body?.commit !== deploySha) {
    throw new Error("Deployment Worker did not serve the expected commit");
  }
  if (body?.environment !== target.environment) {
    throw new Error("Deployment health returned the wrong environment");
  }
  return { kind: "deployment", deploySha, environment: target.environment };
}

export function validatePairedEvidence(
  text,
  deploySha,
  sourceSha = deploySha,
  placementPolicy: { mode: string; deploySha?: string; region?: string } = {
    mode: "default",
  },
) {
  if (
    placementPolicy.mode !== "default" &&
    !(
      placementPolicy.mode === "targeted" &&
      placementPolicy.deploySha === deploySha &&
      /^[a-z0-9]+:[a-z0-9-]+$/.test(placementPolicy.region ?? "")
    )
  )
    throw new Error("Invalid deployment placement policy");
  const records = parseJsonLines(text, "Paired latency evidence");
  if (records.length !== EXPECTED_PAIRED_RECORDS) {
    throw new Error(
      `Paired latency evidence must contain ${EXPECTED_PAIRED_RECORDS} records`,
    );
  }
  const counts = { direct: 0, gateway: 0 };
  const placementLocations = { reported: 0, unavailable: 0 };
  for (const record of records) {
    if (record.target !== "direct" && record.target !== "gateway") {
      throw new Error("Paired latency evidence contains an unexpected target");
    }
    counts[record.target]++;
    if (record.temperature !== 0) {
      throw new Error(
        "Paired latency evidence must use zero-temperature proof sampling",
      );
    }
    if (
      record.ok !== true ||
      record.transportOk !== true ||
      record.proofMatched !== true
    ) {
      throw new Error("Paired latency evidence contains a failed proof");
    }
    if (
      record.ci?.sha !== sourceSha ||
      record.ci?.gatewayDeploySha !== deploySha
    ) {
      throw new Error(
        "Paired latency evidence is not bound to source and deployment SHAs",
      );
    }
    const placement = record.headers?.["cf-placement"];
    // Staging also emits the exact value "remote-" on direct health requests.
    // It identifies remote execution but supplies no location. Retain those raw
    // bytes and disclose the missing location; never infer an airport or region.
    const targetedLocationUnavailable =
      placementPolicy.mode === "targeted" && placement === "remote-";
    if (
      record.target === "gateway" &&
      placement !== undefined &&
      !isCloudflarePlacement(placement) &&
      !targetedLocationUnavailable
    ) {
      throw new Error(
        "Gateway latency evidence contains an invalid Worker placement",
      );
    }
    if (
      record.target === "gateway" &&
      placementPolicy.mode !== "targeted" &&
      typeof placement === "string" &&
      placement.startsWith("remote-")
    ) {
      throw new Error(
        "Gateway latency evidence observed remote Worker placement",
      );
    }
    if (record.target === "gateway") {
      if (placement === undefined || targetedLocationUnavailable)
        placementLocations.unavailable++;
      else placementLocations.reported++;
    }
  }
  if (counts.direct !== 22 || counts.gateway !== 22) {
    throw new Error("Paired latency evidence is not a balanced 20-run matrix");
  }
  return { records, counts, placementLocations };
}

export function validateAuthEvidence(text, deploySha, runSuspended = false) {
  const records = parseJsonLines(text, "Inference auth evidence");
  const expectedRecordCount = runSuspended ? 45 : 44;
  if (records.length !== expectedRecordCount) {
    throw new Error(
      `Inference auth evidence must contain ${expectedRecordCount} records`,
    );
  }
  const deployment = records.filter((record) => record.kind === "deployment");
  const samples = records.filter((record) => record.kind === "sample");
  const guards = records.filter((record) => record.kind === "guard");
  const summaries = records.filter((record) => record.kind === "summary");
  if (
    deployment.length !== 1 ||
    samples.length !== 40 ||
    guards.length !== (runSuspended ? 3 : 2) ||
    summaries.length !== 1
  ) {
    throw new Error("Inference auth evidence has an invalid record matrix");
  }
  if (
    deployment[0].deploySha !== deploySha ||
    deployment[0].environment !== "staging"
  ) {
    throw new Error("Inference auth deployment evidence is not exact staging");
  }
  const hits = samples.filter((record) => record.phase === "hit");
  const misses = samples.filter((record) => record.phase === "miss");
  if (hits.length !== 30 || misses.length !== 10) {
    throw new Error("Inference auth evidence has an invalid hit/miss count");
  }
  for (const record of records.filter((value) => value.kind !== "deployment")) {
    if (record.deploySha !== deploySha) {
      throw new Error(
        "Inference auth evidence contains a different deploy SHA",
      );
    }
  }
  for (const record of hits) {
    if (
      record.status !== 400 ||
      record.auth?.read !== "hit" ||
      record.auth?.result !== "authorized_cache"
    ) {
      throw new Error(
        "Inference auth hit evidence is not a cache authorization",
      );
    }
  }
  for (const record of misses) {
    if (
      record.status !== 400 ||
      record.auth?.read !== "miss" ||
      record.auth?.authoritative !== "authorized" ||
      record.auth?.write !== "deferred" ||
      record.auth?.result !== "authorized_origin"
    ) {
      throw new Error("Inference auth miss evidence is not authoritative");
    }
  }
  const guardByName = new Map(guards.map((record) => [record.guard, record]));
  if (
    guardByName.get("invalid_key")?.status !== 401 ||
    guardByName.get("forged_probe")?.status !== 400
  ) {
    throw new Error("Inference auth guard evidence is incomplete");
  }
  const suspendedGuard = guardByName.get("suspended_key");
  if (
    (runSuspended && suspendedGuard?.status !== 403) ||
    (!runSuspended && suspendedGuard !== undefined)
  ) {
    throw new Error("Inference auth suspended guard evidence is inconsistent");
  }
  const expectedSuspendedStatus = runSuspended ? "observed" : "not_requested";
  if (summaries[0]?.suspendedGuard !== expectedSuspendedStatus) {
    throw new Error("Inference auth summary misstates the suspended guard");
  }
  const traceIds = [...samples, ...guards].map((record) => record.traceId);
  if (
    traceIds.length !== (runSuspended ? 43 : 42) ||
    new Set(traceIds).size !== traceIds.length ||
    traceIds.some((traceId) => !TRACE_ID_PATTERN.test(traceId))
  ) {
    throw new Error("Inference auth evidence has invalid trace correlation");
  }
  return { records, traceIds };
}

async function withPrivateCaptureDirectory({ prefix, label, task, root }) {
  const directory = await mkdtemp(join(root, prefix));
  await chmod(directory, 0o700);
  let result;
  let failure;
  try {
    result = await task(directory);
  } catch (error) {
    // error-policy:J5 the same failure is rethrown immediately after its raw
    // private capture directory has been removed.
    failure = error;
  }
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (cause) {
    // error-policy:J2 raw capture cleanup is a security boundary and therefore
    // cannot degrade to a warning or a successful certification.
    throw new Error(`Private ${label} cleanup failed`, { cause });
  }
  if (failure) throw failure;
  return result;
}

export async function withPrivateTailDirectory(task, root = tmpdir()) {
  return await withPrivateCaptureDirectory({
    prefix: "eliza-inference-auth-tail-",
    label: "Worker Tail",
    task,
    root,
  });
}

export async function withPrivateTraceDirectory(task, root = tmpdir()) {
  return await withPrivateCaptureDirectory({
    prefix: "eliza-inference-trace-",
    label: "Cloudflare trace",
    task,
    root,
  });
}

async function runCommandToFile({
  command,
  args,
  stdoutPath,
  stderrPath,
  env,
  label,
  boundedFailurePrefix,
}) {
  const stdout = await open(stdoutPath, "wx", 0o600);
  const stderr = await open(stderrPath, "wx", 0o600);
  try {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", stdout.fd, stderr.fd],
    });
    const exitCode = await new Promise((resolvePromise, rejectPromise) => {
      child.once("error", (cause) => {
        rejectPromise(new Error(`${label} could not start`, { cause }));
      });
      child.once("exit", (code, signal) => {
        if (signal) {
          rejectPromise(new Error(`${label} exited from signal ${signal}`));
          return;
        }
        resolvePromise(code ?? 1);
      });
    });
    if (exitCode !== 0) {
      const boundedFailure = boundedFailurePrefix
        ? extractBoundedChildFailure(
            await readFile(stderrPath, "utf8"),
            boundedFailurePrefix,
          )
        : null;
      throw new Error(
        `${label} failed with exit ${exitCode}${boundedFailure ? `: ${boundedFailure}` : ""}`,
      );
    }
  } finally {
    await Promise.all([stdout.close(), stderr.close()]);
  }
}

/**
 * Retain only the deliberately bounded category emitted by a trusted child
 * CLI. Arbitrary stderr, response bodies, headers, and nested causes remain
 * private even when a provider or transport failure includes their contents.
 */
export function extractBoundedChildFailure(stderrText, expectedPrefix) {
  const marker = `[${expectedPrefix}] `;
  const matchingLine = stderrText
    .split(/\r?\n/)
    .findLast((line) => line.startsWith(marker));
  if (!matchingLine || matchingLine.length > 256) return null;
  const message = matchingLine.slice(marker.length);
  if (!/^[A-Za-z0-9][A-Za-z0-9 .,:;_()/-]*$/.test(message)) return null;
  return matchingLine;
}

async function startPrivateTail(directory, env) {
  const rawPath = join(directory, "wrangler-tail.raw.json");
  const stderrPath = join(directory, "wrangler-tail.stderr");
  const stdout = await open(rawPath, "wx", 0o600);
  const stderr = await open(stderrPath, "wx", 0o600);
  const child = spawn(
    "bunx",
    ["wrangler@4.116.0", "tail", STAGING_WORKER, "--format", "json"],
    { env, stdio: ["ignore", stdout.fd, stderr.fd] },
  );
  await Promise.all([stdout.close(), stderr.close()]);
  return { child, rawPath };
}

async function raceTailLifetime(child, operation) {
  return await new Promise((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onError = (cause) => {
      cleanup();
      rejectPromise(new Error("Worker Tail could not start", { cause }));
    };
    const onExit = (code, signal) => {
      cleanup();
      rejectPromise(
        new Error(
          `Worker Tail stopped before evidence capture (${signal ?? code ?? "unknown"})`,
        ),
      );
    };
    child.once("error", onError);
    child.once("exit", onExit);
    operation.then(
      (value) => {
        cleanup();
        resolvePromise(value);
      },
      (error) => {
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

async function stopTail(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolvePromise) => {
    child.once("exit", () => resolvePromise(true));
  });
  child.kill("SIGINT");
  const stopped = await Promise.race([exited, sleep(5_000).then(() => false)]);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function waitForSanitizedTail(rawPath, traceIds, deploySha) {
  let lastFailure;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (attempt > 0) await sleep(250);
    try {
      const rawText = await readFile(rawPath, "utf8");
      return sanitizeInferenceAuthTail(rawText, traceIds, deploySha);
    } catch (error) {
      // error-policy:J3 a live JSON stream can be incomplete between writes;
      // only a fully sanitized fixed-schema result leaves this retry boundary.
      lastFailure = error;
    }
  }
  throw new Error(
    `Worker Tail did not yield complete sanitized auth evidence (${inferenceAuthTailFailureCode(lastFailure)})`,
    {
      cause: lastFailure,
    },
  );
}

async function runPaired({
  deploySha,
  sourceSha,
  placementPolicy,
  outputDir,
  env,
  probeCase = "qwen-3.8-27b@high@max",
  environment = "staging",
}) {
  requirePairedSecrets(env);
  const outputPath = join(outputDir, "paired.jsonl");
  const stderrPath = join(outputDir, ".paired.stderr");
  const scriptPath = new URL("./chat-latency.ts", import.meta.url);
  try {
    await runCommandToFile({
      command: process.execPath,
      args: [
        scriptPath.pathname,
        "--target",
        "paired",
        "--gateway-base-url",
        certificationTarget(environment).baseUrl,
        "--direct-base-url",
        CEREBRAS_BASE_URL,
        "--gateway-api-key-env",
        "ELIZAOS_CLOUD_API_KEY",
        "--direct-api-key-env",
        "CEREBRAS_API_KEY",
        "--case",
        probeCase,
        "--repeat",
        "20",
        "--idle-ms",
        "500",
        "--pair-interval-ms",
        "250",
        "--seed",
        `${environment}-${deploySha}`,
      ],
      stdoutPath: outputPath,
      stderrPath,
      env: { ...env, ELIZA_GATEWAY_DEPLOY_SHA: deploySha },
      label: "Paired latency probe",
    });
    return validatePairedEvidence(
      await readFile(outputPath, "utf8"),
      deploySha,
      sourceSha,
      placementPolicy,
    );
  } finally {
    await rm(stderrPath, { force: true });
  }
}

/** Retain sanitized API denials even when raw capture cleanup precedes CLI failure. */
export async function runTraces(
  { deploySha, outputDir, env, pairedRecords, worker, environment = "staging" },
  { fetchImpl = fetch } = {},
) {
  const secrets = requireTraceSecrets(env);
  const privateRoot = env.RUNNER_TEMP?.trim() || tmpdir();
  return await withPrivateTraceDirectory(async (directory) => {
    let evidence;
    try {
      evidence = await collectInferenceTraceEvidence({
        pairedRecords,
        environment,
        worker,
        deploySha,
        accountId: secrets.cloudflareAccountId,
        apiToken: secrets.cloudflareApiToken,
        privateDirectory: directory,
        fetchImpl,
      });
    } catch (error) {
      // error-policy:J2 retain only the collector's validated denial before
      // rethrowing; withPrivateTraceDirectory still removes every raw response.
      if (error instanceof CloudflareTraceApiError) {
        try {
          await writeFile(
            join(outputDir, "trace-denial.json"),
            `${JSON.stringify({ kind: "cloudflare_trace_api_denial", ...error.diagnostic })}\n`,
            { mode: 0o600, flag: "wx" },
          );
        } catch (cause) {
          // error-policy:J2 evidence retention failure must not mask the API
          // denial or expose a filesystem path through the CLI message.
          throw new Error(
            "Cloudflare trace denial evidence could not be retained",
            {
              cause: new AggregateError([error, cause]),
            },
          );
        }
      }
      throw error;
    }
    await writeFile(
      join(outputDir, "inference-traces.json"),
      `${JSON.stringify(evidence)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    return {
      status: evidence.status,
      reason: evidence.reason,
      coverage: evidence.coverage,
    };
  }, privateRoot);
}

type InferenceAuthPhase =
  | "tail_start"
  | "tail_readiness"
  | "auth_samples"
  | "tail_evidence"
  | "tail_teardown";

export class InferenceAuthPhaseFailure extends Error {
  readonly phase: InferenceAuthPhase;

  constructor(phase: InferenceAuthPhase, cause: unknown) {
    super(`Inference auth ${phase} failed`, { cause });
    this.name = "InferenceAuthPhaseFailure";
    this.phase = phase;
  }
}

export async function retainAuthFailure(outputDir: string, failure: unknown) {
  const phases = new Set([
    "tail_start",
    "tail_readiness",
    "auth_samples",
    "tail_evidence",
    "tail_teardown",
  ]);
  const phase =
    failure instanceof InferenceAuthPhaseFailure && phases.has(failure.phase)
      ? failure.phase
      : "unknown";
  const status =
    failure instanceof InferenceAuthPhaseFailure &&
    failure.cause instanceof AuthProbeHttpStatusError
      ? failure.cause.status
      : null;
  await writeFile(
    join(outputDir, "auth-failure.json"),
    `${JSON.stringify({
      kind: "inference_auth_phase_failure",
      phase,
      category: status === null ? "phase_failed" : "unexpected_http_status",
      httpStatus: status,
    })}\n`,
    { mode: 0o600, flag: "wx" },
  );
}

async function runAuth({ deploySha, outputDir, env, runSuspended }) {
  const secrets = requireAuthSecrets(env, runSuspended);
  const privateRoot = env.RUNNER_TEMP?.trim() || tmpdir();
  return await withPrivateTailDirectory(async (directory) => {
    let tail: Awaited<ReturnType<typeof startPrivateTail>>;
    try {
      tail = await startPrivateTail(directory, env);
    } catch (cause) {
      // error-policy:J2 retain the actual startup cause without publishing Tail bytes.
      throw new InferenceAuthPhaseFailure("tail_start", cause);
    }
    const { child, rawPath } = tail;
    let phase: InferenceAuthPhase = "tail_readiness";
    let failure;
    let result;
    try {
      await raceTailLifetime(
        child,
        waitForInferenceAuthTail({
          baseUrl: STAGING_BASE_URL,
          apiKey: secrets.apiKey,
          probeToken: secrets.probeToken,
          deploySha,
          timeoutMs: 30_000,
          readTail: () => readFileSync(rawPath, "utf8"),
        }),
      );
      phase = "auth_samples";
      const outputPath = join(outputDir, "inference-auth.jsonl");
      const stderrPath = join(directory, "inference-auth.stderr");
      const scriptPath = new URL(
        "./inference-auth-latency.ts",
        import.meta.url,
      );
      await raceTailLifetime(
        child,
        runCommandToFile({
          command: process.execPath,
          args: [
            scriptPath.pathname,
            "--base-url",
            STAGING_BASE_URL,
            "--api-key-env",
            "ELIZAOS_CLOUD_API_KEY",
            "--probe-token-env",
            "INFERENCE_AUTH_PROBE_TOKEN",
            "--deploy-sha",
            deploySha,
            "--hit-count",
            "30",
            "--miss-count",
            "10",
            "--timeout-ms",
            "30000",
            "--interval-ms",
            "250",
            ...(runSuspended
              ? ["--suspended-api-key-env", "ELIZA_STAGING_SUSPENDED_API_KEY"]
              : []),
          ],
          stdoutPath: outputPath,
          stderrPath,
          env,
          label: "Inference auth probe",
          boundedFailurePrefix: "inference-auth-latency",
        }),
      );
      const validation = validateAuthEvidence(
        await readFile(outputPath, "utf8"),
        deploySha,
        runSuspended,
      );
      phase = "tail_evidence";
      const workerRecords = await raceTailLifetime(
        child,
        waitForSanitizedTail(rawPath, validation.traceIds, deploySha),
      );
      const workerPath = join(outputDir, "inference-auth-worker.jsonl");
      await writeFile(
        workerPath,
        `${workerRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
        { mode: 0o600, flag: "wx" },
      );
      result = {
        records: validation.records.length,
        workerRecords: workerRecords.length,
        suspendedGuard: runSuspended ? "observed" : "not_requested",
        deferredCacheWriteMs: summarizeDeferredCacheWrites(workerRecords),
      };
    } catch (error) {
      // error-policy:J5 the original cause is retained after the Tail subprocess
      // is stopped and withPrivateTailDirectory removes every raw byte.
      failure = new InferenceAuthPhaseFailure(phase, error);
    } finally {
      try {
        await stopTail(child);
      } catch (cause) {
        // error-policy:J2 a Tail process that cannot be terminated invalidates
        // the certification rather than leaving credentialed observation alive.
        failure = new InferenceAuthPhaseFailure(
          "tail_teardown",
          failure ? new AggregateError([failure, cause]) : cause,
        );
      }
    }
    if (failure) throw failure;
    return result;
  }, privateRoot);
}

export async function runCertification(
  options,
  { env = process.env, fetchImpl = fetch } = {},
) {
  const target = certificationTarget(options.environment);
  if (
    target.environment === "production" &&
    (options.runAuth || options.runSuspended)
  ) {
    throw new Error("Auth cache probes are supported only in staging");
  }
  const source = await verifyCertificationSource({
    environment: target.environment,
    sourceRef: env.GITHUB_REF,
    sourceSha: env.GITHUB_SHA,
    deploySha: options.deploySha,
    acknowledgedContractDigest: options.acknowledgedContractDigest,
  });
  await mkdir(options.outputDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(options.outputDir, "source.json"),
    `${JSON.stringify(source)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  const placementPolicy = await readDeploymentPlacement(options.deploySha, {
    environment: target.environment,
  });
  await writeFile(
    join(options.outputDir, "placement.json"),
    `${JSON.stringify(placementPolicy)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  const { paired, auth, traces } = await withVerifiedDeployment(
    options.deploySha,
    (sha) => verifyExactDeployment(sha, fetchImpl, target.environment),
    async (deployment) => {
      await writeFile(
        join(options.outputDir, "deployment.json"),
        `${JSON.stringify(deployment)}\n`,
        { mode: 0o600, flag: "wx" },
      );
      const paired = await runPaired({
        ...options,
        sourceSha: source.sourceSha,
        placementPolicy,
        env,
      });
      // Start trace lookup immediately after the paired calls. Its rejection is
      // observed here so a slower auth failure cannot create an unhandled promise;
      // the finally below still waits for private-response cleanup and evidence.
      const traceOutcomePromise = runTraces({
        ...options,
        env,
        worker: placementPolicy.worker,
        pairedRecords: paired.records,
      }).then(
        (value) => ({ value, error: null }),
        (error) => ({ value: null, error }),
      );
      let auth = {
        skipped: true,
        reason: "not_requested",
        suspendedGuard: "not_requested",
      };
      let authFailure;
      let traceOutcome;
      try {
        if (options.runAuth) auth = await runAuth({ ...options, env });
      } catch (error) {
        // error-policy:J5 the same auth failure is rethrown after the concurrent
        // trace capture has finished and removed all raw telemetry.
        authFailure = error;
        try {
          await retainAuthFailure(options.outputDir, error);
        } catch (cause) {
          // error-policy:J2 evidence retention failure cannot hide the original auth failure.
          authFailure = new Error(
            "Inference auth failure evidence could not be retained",
            {
              cause: new AggregateError([error, cause]),
            },
          );
        }
      } finally {
        traceOutcome = await traceOutcomePromise;
      }
      if (authFailure && traceOutcome.error) {
        // error-policy:J2 neither boundary may hide the other; retain both causes
        // privately while the CLI emits only this bounded category.
        throw new Error(
          "Auth probe and distributed trace collection both failed",
          {
            cause: new AggregateError([authFailure, traceOutcome.error]),
          },
        );
      }
      if (authFailure) throw authFailure;
      if (traceOutcome.error) throw traceOutcome.error;
      return { paired, auth, traces: traceOutcome.value };
    },
  );
  const summary = {
    kind: "cloud_latency_certification",
    deploySha: options.deploySha,
    source,
    environment: target.environment,
    paired: {
      records: paired.records.length,
      counts: paired.counts,
      placementLocations: paired.placementLocations,
    },
    auth,
    traces,
  };
  await writeFile(
    join(options.outputDir, "summary.json"),
    `${JSON.stringify(summary)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCertification(parseCertificationArgs(process.argv.slice(2))).catch(
    (error) => {
      // error-policy:J1 the CLI emits one bounded category; child stderr, raw
      // Tail bytes, request headers, and nested causes never reach Actions logs.
      process.stderr.write(
        `[cloud-latency-certification] ${error instanceof Error ? error.message : "unknown failure"}\n`,
      );
      process.exitCode = 1;
    },
  );
}
