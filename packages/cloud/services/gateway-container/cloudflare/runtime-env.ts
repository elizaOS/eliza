/**
 * Builds the container environment map from `GATEWAY_RUNTIME_CONFIG` plus
 * bounded standalone Worker overrides for the 7 Network bridge settings.
 *
 * Core gateway, Redis, bootstrap, Telegram, Blooio, and configuration-proof
 * settings remain strictly owned by `GATEWAY_RUNTIME_CONFIG`.
 */

export const GATEWAY_NETWORK_OVERRIDE_KEYS = [
  "NETWORK_SERVICE_URL",
  "SERVICE_TURN_SECRET",
  "NETWORK_TAKEOVER",
  "NETWORK_TAKEOVER_ALLOWLIST",
  "NETWORK_OWNED_INGRESS_POLICY",
  "NETWORK_SHARED_PROJECT",
  "NETWORK_PERSONAL_CONTINUITY_ENABLED",
] as const;

export type GatewayNetworkOverrideKey =
  (typeof GATEWAY_NETWORK_OVERRIDE_KEYS)[number];

export interface GatewayContainerRuntimeEnv {
  GATEWAY_KIND: string;
  DEPLOYMENT_ENV: string;
  GATEWAY_RUNTIME_CONFIG?: string;
  BUILD_ID: string;
  NETWORK_SERVICE_URL?: string;
  SERVICE_TURN_SECRET?: string;
  NETWORK_TAKEOVER?: string;
  NETWORK_TAKEOVER_ALLOWLIST?: string;
  NETWORK_OWNED_INGRESS_POLICY?: string;
  NETWORK_SHARED_PROJECT?: string;
  NETWORK_PERSONAL_CONTINUITY_ENABLED?: string;
}

const NETWORK_MIN_TURN_SECRET_LENGTH = 32;
const NETWORK_SHARED_PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function validateNetworkServiceUrl(raw: string): string {
  const trimmed = raw.trim();
  let endpoint: URL;
  try {
    endpoint = new URL(trimmed);
  } catch {
    throw new Error("NETWORK_SERVICE_URL must be a valid https:// URL");
  }
  const host = endpoint.hostname.toLowerCase();
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    host === "railway.internal" ||
    host.endsWith(".railway.internal")
  ) {
    throw new Error(
      "NETWORK_SERVICE_URL must be an https:// URL reachable from Cloudflare",
    );
  }
  return trimmed;
}

export function resolveGatewayContainerEnvVars(
  env: GatewayContainerRuntimeEnv,
  podId: string = crypto.randomUUID(),
): Record<string, string> {
  if (!["webhook", "discord"].includes(env.GATEWAY_KIND)) {
    throw new Error("GATEWAY_KIND must identify the deployed gateway image");
  }
  if (!/^[a-f0-9]{40}$/.test(env.BUILD_ID)) {
    throw new Error("BUILD_ID must identify the deployed runtime source");
  }
  const config: unknown = JSON.parse(env.GATEWAY_RUNTIME_CONFIG ?? "null");
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("GATEWAY_RUNTIME_CONFIG must be a settings object");
  }
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value !== "string") {
      throw new Error("Gateway settings must be strings");
    }
    // The image supplies its source marker; runtime settings cannot replace it.
    if (!key.startsWith("RAILWAY_") && key !== "ELIZA_GATEWAY_SOURCE_SHA") {
      settings[key] = value;
    }
  }
  if (
    !["staging", "production"].includes(env.DEPLOYMENT_ENV) ||
    (settings.ENVIRONMENT && settings.ENVIRONMENT !== env.DEPLOYMENT_ENV)
  ) {
    throw new Error(
      "Gateway configuration does not match deployment environment",
    );
  }
  if (!settings.GATEWAY_BOOTSTRAP_SECRET?.trim()) {
    throw new Error("GATEWAY_BOOTSTRAP_SECRET is required");
  }
  if (!settings.REDIS_URL && !settings.KV_REST_API_URL) {
    throw new Error("A durable gateway state service is required");
  }
  for (const key of ["REDIS_URL", "KV_REST_API_URL"]) {
    if (!settings[key]) continue;
    const endpoint = new URL(settings[key]);
    if (endpoint.hostname.endsWith(".railway.internal")) {
      throw new Error(`${key} must be reachable from Cloudflare`);
    }
  }

  // Bounded standalone Worker overrides for the 7 Network bridge settings only.
  // Never overlays core/proof settings owned by GATEWAY_RUNTIME_CONFIG.
  for (const key of GATEWAY_NETWORK_OVERRIDE_KEYS) {
    const override = env[key];
    if (typeof override !== "string") continue;
    const trimmed = override.trim();
    if (!trimmed) continue;
    if (key === "NETWORK_SERVICE_URL") {
      settings[key] = validateNetworkServiceUrl(trimmed);
    } else if (key === "SERVICE_TURN_SECRET") {
      if (trimmed.length < NETWORK_MIN_TURN_SECRET_LENGTH) {
        throw new Error(
          `SERVICE_TURN_SECRET override must be at least ${NETWORK_MIN_TURN_SECRET_LENGTH} characters`,
        );
      }
      settings[key] = trimmed;
    } else if (key === "NETWORK_TAKEOVER") {
      if (trimmed !== "0" && trimmed !== "1") {
        throw new Error('NETWORK_TAKEOVER override must be "0" or "1"');
      }
      settings[key] = trimmed;
    } else if (key === "NETWORK_SHARED_PROJECT") {
      if (!NETWORK_SHARED_PROJECT_PATTERN.test(trimmed)) {
        throw new Error(
          "NETWORK_SHARED_PROJECT override must be a valid project slug",
        );
      }
      settings[key] = trimmed;
    } else if (key === "NETWORK_PERSONAL_CONTINUITY_ENABLED") {
      if (trimmed !== "true" && trimmed !== "false") {
        throw new Error(
          'NETWORK_PERSONAL_CONTINUITY_ENABLED override must be "true" or "false"',
        );
      }
      settings[key] = trimmed;
    } else {
      settings[key] = trimmed;
    }
  }

  if (settings.NETWORK_SERVICE_URL?.trim()) {
    settings.NETWORK_SERVICE_URL = validateNetworkServiceUrl(
      settings.NETWORK_SERVICE_URL,
    );
  }

  return {
    ...settings,
    PORT: "3000",
    BUILD_ID: env.BUILD_ID,
    POD_NAME: `cloudflare-${env.GATEWAY_KIND}-${podId}`,
  };
}
