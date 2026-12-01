// spec/cloud/deployment.md, "Public Eliza Cloud serves each chat model through its configured provider"
import fs from "node:fs"
import { parseProfile } from "@elizaos/cloud"
import { Effect } from "effect"
import { publicChatRoute } from "../dist/gen/cloud__deployment.js"
import { builtinModules } from "node:module"
import path from "node:path"
import { build, type Plugin } from "esbuild"

const packageDir = path.resolve(import.meta.dirname, "..")
const outDir = path.join(packageDir, "dist/worker")
const compiledWorker = path.join(packageDir, "dist/src/worker.js")
const bareBuiltins = new Set(builtinModules.filter((name) => !name.startsWith("node:")))

function cloudWorkerBuildPlugins(): Plugin[] {
  return [
    {
      name: "resolve-compiled-cloud-worker",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^\.\.\/src\/worker\.vibe$/ }, () => ({
          path: compiledWorker,
        }))
        pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path === "pg-native") {
            return { path: "pg-native", namespace: "empty-stub" }
          }
          if (bareBuiltins.has(args.path)) {
            return { path: `node:${args.path}`, external: true }
          }
          return undefined
        })
        pluginBuild.onLoad({ filter: /.*/, namespace: "empty-stub" }, () => ({
          contents: "export default {}",
          loader: "js",
        }))
      },
    },
  ]
}

function readBundledProfile(): string | undefined {
  const profileFile = process.env.ELIZA_CLOUD_PROFILE_FILE?.trim()
  const raw = process.env.ELIZA_CLOUD_V4_PROFILE?.trim() || (profileFile ? fs.readFileSync(profileFile, "utf8").trim() : undefined)
  if (raw === undefined) return undefined
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    throw new Error("The reviewed Eliza Cloud profile must contain valid JSON")
  }
  const { environments } = Effect.runSync(parseProfile(input))
  for (const [stage, settings] of Object.entries(environments)) {
    const { inference, speech } = settings
    if (!settings.capabilities.includes("inference") || !settings.capabilities.includes("speech") ||
      !inference?.models.length || speech?.apiKeyEnv !== "CARTESIA_API_KEY") {
      throw new Error(`Eliza Cloud ${stage} requires a chat catalog and its Cartesia speech binding`)
    }
    const providers = inference.providers.map(({ id }) => id)
    for (const model of inference.models) {
      if (!publicChatRoute(providers, model.provider, model.upstreamModel)) {
        throw new Error(`Eliza Cloud ${stage} model ${model.id} has no configured upstream route`)
      }
    }
  }
  return raw
}

async function main(): Promise<void> {
  if (!fs.existsSync(compiledWorker)) {
    throw new Error(`Missing compiled worker module: ${compiledWorker}`)
  }
  fs.mkdirSync(outDir, { recursive: true })
  const bundledProfile = readBundledProfile()
  const define = {
    __BUNDLED_CLOUD_PROFILE__: bundledProfile === undefined ? "undefined" : JSON.stringify(bundledProfile),
  }
  const common = {
    bundle: true,
    format: "esm" as const,
    platform: "node" as const,
    target: "es2024",
    conditions: ["workerd", "worker"],
    mainFields: ["module", "main"],
    external: ["node:*", "cloudflare:*"],
    banner: {
      js: 'import { createRequire as __alchemyCreateRequire } from "node:module"; const require = __alchemyCreateRequire(import.meta.url);',
    },
    plugins: cloudWorkerBuildPlugins(),
    define,
    sourcemap: false,
    logLevel: "error" as const,
  }
  await Promise.all([
    build({
      ...common,
      entryPoints: [path.join(packageDir, "deploy/worker-entry.ts")],
      outfile: path.join(outDir, "entry.mjs"),
    }),
    build({
      ...common,
      entryPoints: [path.join(packageDir, "deploy/worker-entry-production.ts")],
      outfile: path.join(outDir, "entry-production.mjs"),
    }),
  ])
}

await main()
