import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const account = "23cf6feaeaa541f6a0675053c33da768";
const zone = "eliza.app";
const host = "api-v3-staging.eliza.app";
const origin = "https://" + host;
const worker = "eliza-cloud-v3-api-staging";
const gate = "eliza-cloud-admission-staging";
const hyperdrive = "ef65eb94c74144a3a3848ad1945571fb";
const kv = "f7e24faaff734e7c8cd8e12b093c3571";
const bucket = "eliza-cloud-blob-staging";
const required = [
  "ELIZA_V3_INFERENCE_REDIS_URL",
  "ELIZA_V3_INFERENCE_REDIS_TOKEN",
  "CARTESIA_API_KEY",
  "CARTESIA_STT_USD_PER_CREDIT",
  "CEREBRAS_API_KEY",
];
const optional = [
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "ELEVENLABS_API_KEY",
  "DEEPGRAM_API_KEY",
  "GROQ_API_KEY",
  "INFERENCE_AUTH_PROBE_TOKEN",
  "ELIZA_SERVICE_JWT_SECRET",
  "STEWARD_JWT_SECRET",
];
const oldRoutes = new Map([
  ["api-staging.eliza.app/*", "eliza-cloud-api-staging"],
  ["api.eliza.app/*", "eliza-cloud-api-prod"],
]);

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

export function stageManifest(config) {
  const target = config.env?.staging;
  requireState(
    config.account_id === account &&
      (!target?.account_id || target.account_id === account) &&
      target?.name === worker,
    "unexpected staging account or Worker",
  );
  requireState(
    target.workers_dev === false &&
      target.preview_urls === false &&
      Array.isArray(target.triggers?.crons) &&
      target.triggers.crons.length === 0,
    "stage requires private previews and no cron schedules",
  );
  requireState(
    target.routes?.length === 1 &&
      target.routes[0].pattern === host + "/*" &&
      target.routes[0].zone_name === zone &&
      !target.routes[0].custom_domain,
    "unexpected staging route",
  );
  requireState(
    target.vars?.ENVIRONMENT === "staging" &&
      target.vars.NEXT_PUBLIC_API_URL === origin &&
      target.vars.ELIZA_CLOUD_URL === origin,
    "unexpected stage API origin",
  );
  requireState(
    target.hyperdrive?.length === 1 &&
      target.hyperdrive[0].binding === "HYPERDRIVE" &&
      target.hyperdrive[0].id === hyperdrive &&
      target.kv_namespaces?.length === 1 &&
      target.kv_namespaces[0].binding === "CACHE_KV" &&
      target.kv_namespaces[0].id === kv &&
      target.r2_buckets?.length === 1 &&
      target.r2_buckets[0].binding === "BLOB" &&
      target.r2_buckets[0].bucket_name === bucket,
    "unexpected staging resources",
  );
  requireState(
    !Object.values(target.exports ?? {}).some(
      (item) => item.transferred_to || item.state === "transferred",
    ) &&
      !target.migrations?.some((item) => item.transferred_classes?.length) &&
      target.durable_objects?.bindings?.some(
        (binding) =>
          binding.name === "INFERENCE_ADMISSION_GATES" &&
          binding.class_name === "InferenceAdmissionGate" &&
          binding.script_name === gate,
      ),
    "staging must bind the existing admission owner without a transfer",
  );
  requireState(
    target.exports?.PublicInferenceExposure?.storage === "sqlite" &&
      target.durable_objects.bindings.some(
        (binding) =>
          binding.name === "PUBLIC_INFERENCE_EXPOSURES" &&
          binding.class_name === "PublicInferenceExposure" &&
          !binding.script_name,
      ),
    "isolated capacity must be owned by the staging API",
  );
  return target;
}

function publicPatternHitsHost(pattern) {
  const authority = pattern
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .toLowerCase();
  return authority.startsWith("*")
    ? host.endsWith(authority.slice(1))
    : authority === host;
}

export function routeState({ routes, domains, exactDns, wildcardDns }) {
  requireState(
    Array.isArray(routes) &&
      routes.every((row) => typeof row.pattern === "string"),
    "invalid route inventory",
  );
  for (const [pattern, script] of oldRoutes) {
    const matches = routes.filter((row) => row.pattern === pattern);
    requireState(
      matches.length === 1 && matches[0].script === script,
      "public staging or production route ownership changed",
    );
  }
  const matches = routes.filter(
    (row) => publicPatternHitsHost(row.pattern) || row.script === worker,
  );
  requireState(
    matches.length === 0 ||
      (matches.length === 1 &&
        matches[0].pattern === host + "/*" &&
        matches[0].script === worker),
    "isolated hostname or Worker already has another route",
  );
  requireState(
    domains.length === 0,
    "isolated host or Worker is attached to a custom domain",
  );
  requireState(
    exactDns.length === 0 &&
      wildcardDns.length > 0 &&
      wildcardDns.every(
        (record) =>
          record.name === "*." + zone &&
          record.proxied === true &&
          ["A", "AAAA", "CNAME"].includes(record.type),
      ),
    "isolated host requires the existing proxied zone wildcard and no separate DNS record",
  );
  return matches.length === 1;
}

function identity(settings, requireSecrets) {
  const bindings = settings?.bindings;
  requireState(
    Array.isArray(bindings),
    "missing protected Worker binding inventory",
  );
  const has = (name, test) =>
    bindings.filter((row) => row.name === name).length === 1 &&
    bindings.some((row) => row.name === name && test(row));
  requireState(
    has(
      "ENVIRONMENT",
      (row) => row.type === "plain_text" && row.text === "staging",
    ) &&
      has(
        "ELIZA_CLOUD_URL",
        (row) => row.type === "plain_text" && row.text === origin,
      ) &&
      has(
        "NEXT_PUBLIC_API_URL",
        (row) => row.type === "plain_text" && row.text === origin,
      ),
    "unexpected existing Worker identity",
  );
  requireState(
    has(
      "HYPERDRIVE",
      (row) => row.type === "hyperdrive" && row.id === hyperdrive,
    ) &&
      has(
        "CACHE_KV",
        (row) => row.type === "kv_namespace" && row.namespace_id === kv,
      ) &&
      has(
        "BLOB",
        (row) => row.type === "r2_bucket" && row.bucket_name === bucket,
      ) &&
      has(
        "INFERENCE_ADMISSION_GATES",
        (row) =>
          row.type === "durable_object_namespace" &&
          row.class_name === "InferenceAdmissionGate" &&
          row.script_name === gate,
      ),
    "existing Worker does not own the stage resource identity",
  );
  requireState(
    has(
      "PUBLIC_INFERENCE_EXPOSURES",
      (row) =>
        row.type === "durable_object_namespace" &&
        row.class_name === "PublicInferenceExposure" &&
        (!row.script_name || row.script_name === worker),
    ),
    "isolated capacity is not locally owned",
  );
  if (requireSecrets)
    for (const name of required)
      requireState(
        has(name, (row) => row.type === "secret_text"),
        "required stage binding missing: " + name,
      );
}

export async function inventory(token, fetcher = fetch) {
  const api = async (path, query = {}, missingWorker = false) => {
    const url = new URL("https://api.cloudflare.com/client/v4/" + path);
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    const values = [];
    for (let page = 1; page <= 100; page++) {
      if (page > 1) url.searchParams.set("page", String(page));
      const response = await fetcher(url, {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      const data = await response.json();
      if (
        missingWorker &&
        response.status === 404 &&
        data.success === false &&
        data.errors?.some((error) => error.code === 10007)
      )
        return null;
      requireState(
        response.ok && data.success === true,
        "Cloudflare inventory denied for " +
          path +
          " (" +
          response.status +
          ")",
      );
      if (!Array.isArray(data.result)) return data.result;
      values.push(...data.result);
      const meta = data.result_info;
      if (!meta) return values;
      requireState(
        !meta.cursors?.after && (meta.page === undefined || meta.page === page),
        "unsupported or incomplete inventory page",
      );
      if (
        (typeof meta.total_pages === "number" && page >= meta.total_pages) ||
        (typeof meta.total_count === "number" &&
          values.length >= meta.total_count) ||
        (meta.total_pages === undefined &&
          meta.total_count === undefined &&
          meta.per_page > data.result.length)
      )
        return values;
    }
    throw new Error("incomplete Cloudflare resource inventory");
  };
  const zones = await api("zones", { name: zone, "account.id": account });
  requireState(
    zones.length === 1 &&
      zones[0].account?.id === account &&
      zones[0].name === zone &&
      zones[0].status === "active" &&
      /^[a-f0-9]{32}$/.test(zones[0].id),
    "zone ownership is ambiguous",
  );
  const zonesPath = "zones/" + zones[0].id;
  const workers = "accounts/" + account + "/workers";
  const [routes, domains, exactDns, wildcardDns, settings] = await Promise.all([
    api(zonesPath + "/workers/routes"),
    api(workers + "/domains"),
    api(zonesPath + "/dns_records", { name: host }),
    api(zonesPath + "/dns_records", { name: "*." + zone }),
    api(workers + "/scripts/" + worker + "/settings", {}, true),
  ]);
  requireState(
    Array.isArray(domains) &&
      domains.every(
        (row) =>
          typeof row.hostname === "string" && typeof row.service === "string",
      ),
    "incomplete Worker domain inventory",
  );
  const routed = routeState({
    routes,
    domains: domains.filter(
      (row) => row.hostname === host || row.service === worker,
    ),
    exactDns,
    wildcardDns,
  });
  if (settings) {
    identity(settings, false);
    const [ds, subdomain] = await Promise.all([
      api(workers + "/scripts/" + worker + "/deployments"),
      api(workers + "/scripts/" + worker + "/subdomain"),
    ]);
    requireState(
      subdomain?.enabled === false && subdomain.previews_enabled === false,
      "target has a public workers.dev or preview address",
    );
    requireState(
      Array.isArray(ds.deployments) &&
        ds.deployments.length > 0 &&
        ds.deployments.every((item) =>
          Number.isFinite(Date.parse(item.created_on)),
        ),
      "invalid protected deployment inventory",
    );
    const latest = [...ds.deployments].sort(
      (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
    )[0];
    requireState(
      latest?.versions?.length === 1 &&
        latest.versions[0].percentage === 100 &&
        Boolean(latest.versions[0].version_id),
      "existing target has no single active deployment",
    );
  } else
    requireState(!routed, "public route points at an absent isolated Worker");
  return { settings, routed };
}

export async function deployStage({
  config,
  inspect,
  publish,
  beacons,
  current,
}) {
  stageManifest(config);
  current();
  const before = await inspect();
  if (!before.routed) {
    await publish(false);
    current();
    const privateStage = await inspect();
    requireState(
      !privateStage.routed,
      "new Worker acquired a route during private bootstrap",
    );
    identity(privateStage.settings, true);
  }
  current();
  await publish(true);
  const after = await inspect();
  requireState(
    after.routed,
    "isolated route registration missing after deploy",
  );
  identity(after.settings, true);
  await beacons();
}

async function main() {
  const env = process.env;
  requireState(
    env.GITHUB_REF === "refs/heads/staging-v3" &&
      env.GITHUB_REPOSITORY === "elizaOS/eliza" &&
      /^[0-9a-f]{40}$/.test(env.GITHUB_SHA) &&
      env.CLOUDFLARE_ACCOUNT_ID === account &&
      env.CLOUDFLARE_API_TOKEN &&
      env.STAGING_SESSION_EXCHANGE_FIXTURE_API_KEY,
    "expected a protected exact-source staging release",
  );
  for (const key of required)
    requireState(env[key]?.trim(), "missing stage credential: " + key);
  requireState(
    Boolean(env.KV_REST_API_URL) === Boolean(env.KV_REST_API_TOKEN),
    "incomplete general cache binding",
  );
  const dir = resolve("packages/cloud/api");
  const config = Bun.TOML.parse(
    await Bun.file(join(dir, "wrangler.toml")).text(),
  );
  const policy = JSON.parse(
    config.env.staging.vars.PUBLIC_INFERENCE_EXPOSURE_LIMITS,
  );
  requireState(
    policy.globalMicros === 5_000_000,
    "expected the reviewed five-dollar staging daily cap",
  );
  const temp = mkdtempSync(join(tmpdir(), "isolated-v3-"));
  const file = join(temp, "secrets.json");
  const privateConfig = join(
    dir,
    ".isolated-v3-" + crypto.randomUUID() + ".json",
  );
  try {
    writeFileSync(
      file,
      JSON.stringify(
        Object.fromEntries(
          [...required, ...optional]
            .filter((name) => env[name]?.trim())
            .map((name) => [name, env[name]]),
        ),
      ),
      { mode: 0o600, flag: "wx" },
    );
    const privateManifest = structuredClone(config);
    privateManifest.env.staging.routes = [];
    writeFileSync(privateConfig, JSON.stringify(privateManifest), {
      mode: 0o600,
      flag: "wx",
    });
    await deployStage({
      config,
      inspect: () => inventory(env.CLOUDFLARE_API_TOKEN),
      current() {
        execFileSync(
          "bun",
          [
            "packages/cloud/scripts/canonical-deploy-source-guard.ts",
            "--run-sha",
            env.GITHUB_SHA,
            "--canonical-ref",
            "refs/heads/staging-v3",
          ],
          { stdio: "inherit" },
        );
        requireState(
          execFileSync("git", ["rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim() === env.GITHUB_SHA,
          "checkout source changed",
        );
      },
      publish(publicRoute) {
        execFileSync(
          "bun",
          [
            "x",
            "--no-install",
            "wrangler",
            "deploy",
            "--config",
            publicRoute ? "wrangler.toml" : privateConfig,
            "--env",
            "staging",
            "--secrets-file",
            file,
            "--var",
            "ELIZA_DEPLOY_COMMIT:" + env.GITHUB_SHA,
          ],
          { cwd: dir, stdio: "inherit" },
        );
      },
      async beacons() {
        const get = (path, headers = {}) =>
          fetch(origin + path, {
            headers,
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(12000),
          });
        const health = await get("/api/health");
        const data = await health.json();
        requireState(
          health.ok &&
            data.environment === "staging" &&
            data.commit === env.GITHUB_SHA,
          "exact source or staging health mismatch",
        );
        const who = await get("/api/v1/user", {
          Authorization:
            "Bearer " + env.STAGING_SESSION_EXCHANGE_FIXTURE_API_KEY,
        });
        const user = await who.json();
        requireState(
          who.ok &&
            user.success === true &&
            typeof user.data?.id === "string" &&
            Boolean(user.data?.organization_id),
          "same-stage protected account fixture did not resolve",
        );
        console.log(
          "Staging v3 API and protected account verified on " +
            origin +
            " at " +
            env.GITHUB_SHA,
        );
      },
    });
  } finally {
    rmSync(file, { force: true });
    rmSync(privateConfig, { force: true });
    rmSync(temp, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  await main();
