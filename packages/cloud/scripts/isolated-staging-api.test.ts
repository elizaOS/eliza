import { expect, test } from "bun:test";
import {
  deployStage,
  routeState,
  stageManifest,
} from "./isolated-staging-api.mjs";

const config = Bun.TOML.parse(
  await Bun.file(new URL("../api/wrangler.toml", import.meta.url)).text(),
);
const stage = config.env.staging;
const host = "api-v3-staging.eliza.app";
const ownRoute = { pattern: host + "/*", script: "eliza-cloud-v3-api-staging" };
const routes = [
  { pattern: "api-staging.eliza.app/*", script: "eliza-cloud-api-staging" },
  { pattern: "api.eliza.app/*", script: "eliza-cloud-api-prod" },
];
const dns = { name: "*.eliza.app", type: "A", proxied: true };
const inventory = { routes, domains: [], exactDns: [], wildcardDns: [dns] };

test("new v3 staging shares authoritative admission and owns only its new exposure pool and API route", () => {
  expect(stageManifest(config)).toBe(stage);
  const mustReject = (edit: (value: typeof stage) => void) => {
    const next = structuredClone(config);
    edit(next.env.staging);
    expect(() => stageManifest(next)).toThrow();
  };
  mustReject((target) => {
    target.name = routes[0].script;
  });
  mustReject((target) => {
    target.routes.push({ pattern: routes[1].pattern, zone_name: "eliza.app" });
  });
  mustReject((target) => {
    target.workers_dev = true;
  });
  mustReject((target) => {
    target.triggers.crons.push("0 * * * *");
  });
  mustReject((target) => {
    target.exports.PublicInferenceExposure.transferred_to = routes[0].script;
  });
  mustReject((target) => {
    target.hyperdrive[0].id = "production";
  });
  mustReject((target) => {
    target.durable_objects.bindings = target.durable_objects.bindings.filter(
      (row: { name: string }) => row.name !== "INFERENCE_ADMISSION_GATES",
    );
  });
  expect(routeState(inventory)).toBe(false);
  expect(routeState({ ...inventory, routes: [...routes, ownRoute] })).toBe(
    true,
  );
  for (const extra of [
    { pattern: "https://api-v3-staging.eliza.app/reports/*", script: "pages" },
    { pattern: "*.eliza.app/*", script: "another" },
    { pattern: "reserved.eliza.app/*", script: ownRoute.script },
    { ...ownRoute, script: routes[0].script },
  ])
    expect(() =>
      routeState({ ...inventory, routes: [...routes, extra] }),
    ).toThrow();
  expect(() =>
    routeState({ ...inventory, domains: [{ hostname: host }] }),
  ).toThrow();
  expect(() =>
    routeState({ ...inventory, exactDns: [{ name: host }] }),
  ).toThrow();
  expect(() => routeState({ ...inventory, wildcardDns: [] })).toThrow();
  expect(() => routeState({ ...inventory, routes: [routes[0]] })).toThrow();
});

const settings = {
  bindings: [
    ...["ENVIRONMENT", "ELIZA_CLOUD_URL", "NEXT_PUBLIC_API_URL"].map(
      (name) => ({ name, type: "plain_text", text: stage.vars[name] }),
    ),
    { name: "HYPERDRIVE", type: "hyperdrive", id: stage.hyperdrive[0].id },
    {
      name: "CACHE_KV",
      type: "kv_namespace",
      namespace_id: stage.kv_namespaces[0].id,
    },
    {
      name: "BLOB",
      type: "r2_bucket",
      bucket_name: stage.r2_buckets[0].bucket_name,
    },
    {
      name: "INFERENCE_ADMISSION_GATES",
      type: "durable_object_namespace",
      class_name: "InferenceAdmissionGate",
      script_name: "eliza-cloud-admission-staging",
    },
    {
      name: "PUBLIC_INFERENCE_EXPOSURES",
      type: "durable_object_namespace",
      class_name: "PublicInferenceExposure",
    },
    ...[
      "ELIZA_V3_INFERENCE_REDIS_URL",
      "ELIZA_V3_INFERENCE_REDIS_TOKEN",
      "CARTESIA_API_KEY",
      "CARTESIA_STT_USD_PER_CREDIT",
      "CEREBRAS_API_KEY",
    ].map((name) => ({ name, type: "secret_text" })),
  ],
};

test("registration proves the private new Worker before attaching its route and verifies the protected account last", async () => {
  async function attempt(privateSettings: typeof settings, routed = false) {
    const trace: string[] = [];
    const states = [
      { settings: null, routed: false },
      { settings: privateSettings, routed },
      { settings, routed: true },
    ];
    let error;
    try {
      await deployStage({
        config,
        inspect: async () => states.shift(),
        publish: async (publicRoute: boolean) => {
          trace.push(publicRoute ? "public" : "private");
        },
        current: () => trace.push("source"),
        beacons: async () => {
          trace.push("account");
        },
      });
    } catch (failure) {
      error = failure;
    }
    return { trace, error };
  }
  expect(await attempt(settings)).toEqual({
    trace: ["source", "private", "source", "source", "public", "account"],
    error: undefined,
  });
  for (const name of [
    "PUBLIC_INFERENCE_EXPOSURES",
    "CEREBRAS_API_KEY",
    "HYPERDRIVE",
  ]) {
    const result = await attempt({
      bindings: settings.bindings.filter((row) => row.name !== name),
    });
    expect(result.error).toBeInstanceOf(Error);
    expect(result.trace).toEqual(["source", "private", "source"]);
  }
  expect((await attempt(settings, true)).trace).toEqual([
    "source",
    "private",
    "source",
  ]);
});

test("protected Cloudflare readback rejects a foreign record on a later page and requires the active private Worker identity", async () => {
  const { inventory: inventoryCloudflare } = await import(
    "./isolated-staging-api.mjs"
  );
  const zone = "a".repeat(32);
  async function inspect(drift: string) {
    const paths: string[] = [];
    const result = await inventoryCloudflare("fixture", async (url) => {
      const path = url.pathname;
      paths.push(path);
      const ok = (result: unknown, result_info?: unknown) =>
        Response.json({ success: true, result, result_info });
      if (path.endsWith("/zones"))
        return ok([
          {
            id: zone,
            name: "eliza.app",
            status: "active",
            account: { id: config.account_id },
          },
        ]);
      if (path.endsWith("/routes")) return ok(routes);
      if (path.endsWith("/domains")) {
        const next = url.searchParams.get("page") === "2";
        return ok(
          next && drift === "domain"
            ? [{ hostname: host, service: "other" }]
            : [],
          { page: next ? 2 : 1, total_pages: 2 },
        );
      }
      if (path.endsWith("/dns_records"))
        return ok(
          url.searchParams.get("name") === "*." + "eliza.app" ? [dns] : [],
        );
      if (path.endsWith("/settings")) {
        if (drift === "missing")
          return Response.json(
            { success: false, errors: [{ code: 10007 }] },
            { status: 404 },
          );
        if (drift === "forbidden")
          return new Response("denied", { status: 403 });
        return ok(settings);
      }
      if (path.endsWith("/subdomain"))
        return ok({ enabled: false, previews_enabled: drift === "preview" });
      if (path.endsWith("/deployments"))
        return ok({
          deployments: [
            {
              created_on: "2026-01-01T00:00:00Z",
              versions: [
                {
                  percentage: drift === "traffic" ? 50 : 100,
                  version_id: "configured",
                },
              ],
            },
          ],
        });
      throw Error("unexpected protected inventory path");
    });
    return { result, paths };
  }
  expect((await inspect("missing")).result).toEqual({
    settings: null,
    routed: false,
  });
  expect((await inspect("ready")).result).toEqual({ settings, routed: false });
  for (const mode of ["domain", "forbidden", "preview", "traffic"])
    await expect(inspect(mode)).rejects.toThrow();
});
