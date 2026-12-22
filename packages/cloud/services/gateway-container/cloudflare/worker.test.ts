import { describe, expect, test } from "bun:test";
import {
  configurationDigest,
  configurationProof,
  PROOF_SETTINGS,
} from "./configuration-proof";
import {
  GATEWAY_NETWORK_OVERRIDE_KEYS,
  type GatewayContainerRuntimeEnv,
  resolveGatewayContainerEnvVars,
} from "./runtime-env";

const BUILD_ID = "a".repeat(40);
const BASE_RUNTIME_CONFIG: Record<string, string> = {
  ENVIRONMENT: "staging",
  GATEWAY_BOOTSTRAP_SECRET: "bootstrap-".repeat(4),
  GATEWAY_INTERNAL_SECRET: "internal-".repeat(4),
  ELIZA_CLOUD_URL: "https://api-staging.eliza.app",
  AGENT_ROUTER_ORIGIN_HOST: "eliza-staging-1.eliza.app",
  ELIZA_CLOUD_AGENT_BASE_DOMAIN: "cloud-staging.eliza.app",
  ELIZA_APP_TELEGRAM_BOT_ID: "123456789",
  ELIZA_APP_TELEGRAM_BOT_USERNAME: "staging_test_bot",
  ELIZA_APP_TELEGRAM_BOT_TOKEN: "tg-token-fixture",
  ELIZA_APP_TELEGRAM_WEBHOOK_SECRET: "tg-webhook-fixture",
  ELIZA_APP_BLOOIO_API_KEY: "blooio-key-fixture",
  ELIZA_APP_BLOOIO_PHONE_NUMBER: "+14155550100",
  ELIZA_APP_BLOOIO_WEBHOOK_SECRET: "blooio-webhook-fixture",
  ELIZA_APP_WEBHOOK_GATEWAY_SECRET: "gateway-secret-fixture",
  REDIS_URL: "rediss://redis.staging.example:6379",
  NETWORK_SERVICE_URL: "https://old-network-staging.example",
  SERVICE_TURN_SECRET: "old-turn-".repeat(4),
  NETWORK_TAKEOVER: "0",
};

function makeEnv(
  overrides: Partial<GatewayContainerRuntimeEnv> & Record<string, unknown> = {},
): GatewayContainerRuntimeEnv {
  return {
    GATEWAY_KIND: "webhook",
    DEPLOYMENT_ENV: "staging",
    BUILD_ID,
    GATEWAY_RUNTIME_CONFIG: JSON.stringify(BASE_RUNTIME_CONFIG),
    ...overrides,
  } as GatewayContainerRuntimeEnv;
}

describe("GatewayContainer Network bridge overrides", () => {
  test("overlays ONLY the 7 Network bridge keys while preserving GATEWAY_RUNTIME_CONFIG untouched", () => {
    const newTurnSecret = "new-turn-".repeat(4);
    const env = makeEnv({
      NETWORK_SERVICE_URL:
        " https://network-backend-staging.shawmakesmagic.workers.dev ",
      SERVICE_TURN_SECRET: newTurnSecret,
      NETWORK_TAKEOVER: "1",
      NETWORK_TAKEOVER_ALLOWLIST: "+14155550199",
      NETWORK_OWNED_INGRESS_POLICY: '{"project":"eliza-app"}',
      NETWORK_SHARED_PROJECT: " eliza-app ",
      NETWORK_PERSONAL_CONTINUITY_ENABLED: "true",
      // Non-allowlisted standalone keys MUST NOT override GATEWAY_RUNTIME_CONFIG
      ELIZA_CLOUD_URL: "https://attacker.example",
      GATEWAY_BOOTSTRAP_SECRET: "forged-bootstrap",
      GATEWAY_INTERNAL_SECRET: "forged-internal",
      REDIS_URL: "rediss://attacker.example:6379",
    });

    const resolved = resolveGatewayContainerEnvVars(env, "pod-test-1");
    expect(resolved.NETWORK_SERVICE_URL).toBe(
      "https://network-backend-staging.shawmakesmagic.workers.dev",
    );
    expect(resolved.SERVICE_TURN_SECRET).toBe(newTurnSecret);
    expect(resolved.NETWORK_TAKEOVER).toBe("1");
    expect(resolved.NETWORK_TAKEOVER_ALLOWLIST).toBe("+14155550199");
    expect(resolved.NETWORK_OWNED_INGRESS_POLICY).toBe(
      '{"project":"eliza-app"}',
    );
    expect(resolved.NETWORK_SHARED_PROJECT).toBe("eliza-app");
    expect(resolved.NETWORK_PERSONAL_CONTINUITY_ENABLED).toBe("true");
    // Core settings stay strictly bound to GATEWAY_RUNTIME_CONFIG
    expect(resolved.ELIZA_CLOUD_URL).toBe(BASE_RUNTIME_CONFIG.ELIZA_CLOUD_URL);
    expect(resolved.GATEWAY_BOOTSTRAP_SECRET).toBe(
      BASE_RUNTIME_CONFIG.GATEWAY_BOOTSTRAP_SECRET,
    );
    expect(resolved.GATEWAY_INTERNAL_SECRET).toBe(
      BASE_RUNTIME_CONFIG.GATEWAY_INTERNAL_SECRET,
    );
    expect(resolved.REDIS_URL).toBe(BASE_RUNTIME_CONFIG.REDIS_URL);
    expect(resolved.PORT).toBe("3000");
    expect(resolved.BUILD_ID).toBe(BUILD_ID);
    expect(resolved.POD_NAME).toBe("cloudflare-webhook-pod-test-1");
  });

  test("ignores blank overrides and preserves GATEWAY_RUNTIME_CONFIG values", () => {
    const resolved = resolveGatewayContainerEnvVars(
      makeEnv({
        NETWORK_SERVICE_URL: "   ",
        SERVICE_TURN_SECRET: "",
      }),
      "pod-test-2",
    );
    expect(resolved.NETWORK_SERVICE_URL).toBe(
      BASE_RUNTIME_CONFIG.NETWORK_SERVICE_URL,
    );
    expect(resolved.SERVICE_TURN_SECRET).toBe(
      BASE_RUNTIME_CONFIG.SERVICE_TURN_SECRET,
    );
    expect(resolved.NETWORK_TAKEOVER).toBe("0");
  });

  test("rejects non-https, credentialed, or .railway.internal NETWORK_SERVICE_URL and invalid Network overrides", () => {
    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({
          NETWORK_SERVICE_URL: "http://network-backend-staging.example",
        }),
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({
          NETWORK_SERVICE_URL: "https://backend.railway.internal",
        }),
      ),
    ).toThrow(/reachable from Cloudflare/);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({
          NETWORK_SERVICE_URL: "https://user:pass@network.example",
        }),
      ),
    ).toThrow(/reachable from Cloudflare/);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({
          GATEWAY_RUNTIME_CONFIG: JSON.stringify({
            ...BASE_RUNTIME_CONFIG,
            NETWORK_SERVICE_URL: "https://backend.railway.internal",
          }),
        }),
      ),
    ).toThrow(/reachable from Cloudflare/);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({ SERVICE_TURN_SECRET: "too-short" }),
      ),
    ).toThrow(/at least 32/);

    expect(() =>
      resolveGatewayContainerEnvVars(makeEnv({ NETWORK_TAKEOVER: "yes" })),
    ).toThrow(/"0" or "1"/);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({ NETWORK_SHARED_PROJECT: "../evil" }),
      ),
    ).toThrow(/project slug/);

    expect(() =>
      resolveGatewayContainerEnvVars(
        makeEnv({ NETWORK_PERSONAL_CONTINUITY_ENABLED: "1" }),
      ),
    ).toThrow(/"true" or "false"/);
  });

  test("does not overlap with PROOF_SETTINGS or interfere with configurationProof", async () => {
    for (const key of GATEWAY_NETWORK_OVERRIDE_KEYS) {
      expect((PROOF_SETTINGS as readonly string[]).includes(key)).toBe(false);
    }
    const nonce = "b".repeat(64);
    const req = new Request(
      "https://gateway.test/internal/configuration-proof",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${BASE_RUNTIME_CONFIG.GATEWAY_BOOTSTRAP_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ nonce, names: [...PROOF_SETTINGS] }),
      },
    );
    const res = await configurationProof(req, {
      GATEWAY_RUNTIME_CONFIG: JSON.stringify(BASE_RUNTIME_CONFIG),
      GATEWAY_ENABLED: "true",
      GATEWAY_KIND: "webhook",
      DEPLOYMENT_ENV: "staging",
      BUILD_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { digest: string };
    expect(body.digest).toBe(
      configurationDigest(nonce, [...PROOF_SETTINGS], BASE_RUNTIME_CONFIG),
    );
  });
});
