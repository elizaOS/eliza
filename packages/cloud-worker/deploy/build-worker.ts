// spec/cloud/deployment.md, "Public Eliza Cloud serves each chat model through its configured provider"
import fs from "node:fs"
import { parseProfile } from "@elizaos/cloud"
import { Effect } from "effect"
import { publicChatRoute } from "../dist/gen/cloud__deployment.js"
import { builtinModules } from "node:module"
import path from "node:path"
import { build, type Plugin } from "esbuild"

// eslint-disable-next-line no-control-regex
export function cloudBuildText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function cloudBuildSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const cloudBuildValueIdFields = new Set(["capability", "provider", "apiKeyEnv", "upstreamModel", "stage", "kind", "source"])
const cloudBuildValueSourceFields = new Set([])
export function cloudBuildValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (cloudBuildValueIdFields.has(field)) return cloudBuildText(value)
    if (cloudBuildValueSourceFields.has(field)) return cloudBuildSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(cloudBuildValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = cloudBuildText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (cloudBuildValueIdFields.has(field) || cloudBuildValueSourceFields.has(field)) ? field : clean
      const cleaned = cloudBuildValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function cloudBuildName(value: unknown): string {
  return typeof value === "string" ? cloudBuildText(value) : ""
}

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
          if (cloudBuildText(args.path) === "pg-native") {
            return { path: "pg-native", namespace: "empty-stub" }
          }
          if (bareBuiltins.has(cloudBuildText(args.path))) {
            return { path: `node:${cloudBuildText(args.path)}`, external: true }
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
  const env = cloudBuildValue(process.env) as NodeJS.ProcessEnv
  const profileFile = env.ELIZA_CLOUD_PROFILE_FILE?.trim()
  const raw = env.ELIZA_CLOUD_V4_PROFILE?.trim() || (profileFile ? fs.readFileSync(profileFile, "utf8").trim() : undefined)
  if (raw === undefined) return undefined
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    throw new Error("The reviewed Eliza Cloud profile must contain valid JSON")
  }
  const { environments } = Effect.runSync(parseProfile(input))
  for (const [rawStage, rawSettings] of Object.entries(environments)) {
    const stage = cloudBuildText(rawStage)
    const settings = cloudBuildValue(rawSettings) as typeof rawSettings
    const { inference, speech } = settings
    const capabilities = settings.capabilities.map((capability: string) => cloudBuildText(capability))
    if (!capabilities.includes("inference") || !capabilities.includes("speech") ||
      !inference?.models.length || speech?.apiKeyEnv === undefined || cloudBuildText(speech.apiKeyEnv) !== "CARTESIA_API_KEY") {
      throw new Error(`Eliza Cloud ${stage} requires a chat catalog and its Cartesia speech binding`)
    }
    const providers = inference.providers.map(({ id }: { id: string }) => cloudBuildText(id))
    for (const model of inference.models) {
      if (!publicChatRoute(providers, cloudBuildText(model.provider), cloudBuildText(model.upstreamModel))) {
        throw new Error(`Eliza Cloud ${stage} model ${cloudBuildText(model.id)} has no configured upstream route`)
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

if (import.meta.main) await main()
