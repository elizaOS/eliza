/** A rejected product deployment cannot consume an OAuth code before redirect validation. */
import { beforeEach, expect, mock, test } from "bun:test";

process.env.DATABASE_URL = "pglite://memory";
process.env.NODE_ENV = "test";
process.env.MOCK_REDIS = "1";
let providerCalls = 0;
let callbackRedirectUrl = "/cloud/connectors";
mock.module("@elizaos/cloud-shared/lib/cache/client", () => ({
  cache: { get: async () => null, del: async () => {} },
}));
mock.module(
  "@elizaos/cloud-shared/lib/services/oauth/provider-registry",
  () => ({
    getProvider: (id: string) => ({ id, useGenericRoutes: true }),
    isProviderConfigured: () => true,
    getAllProviderIds: () => ["github", "google"],
  }),
);
mock.module("@elizaos/cloud-shared/lib/services/oauth/providers", () => ({
  handleOAuth2Callback: async () => {
    providerCalls++;
    return {
      connectionId: "connection-1",
      organizationId: "org-1",
      userId: "user-1",
      platformUserId: "provider-user-1",
      redirectUrl: callbackRedirectUrl,
    };
  },
}));
mock.module("@elizaos/cloud-shared/lib/services/eliza-app", () => ({
  connectionEnforcementService: {
    invalidateRequiredConnectionCache: async () => {},
  },
}));
mock.module("@elizaos/cloud-shared/lib/services/oauth/invalidation", () => ({
  invalidateOAuthState: async () => {},
}));
const { runWithCloudBindingsAsync } = await import(
  "@elizaos/cloud-shared/lib/runtime/cloud-bindings"
);
const { handleGenericOAuthCallback, resolveNetworkConnectReturnUrl } =
  await import("./generic-callback");
const request = (
  host: string,
  options: { platform?: string; environment?: string } = {},
) => {
  const platform = options.platform ?? "github";
  return runWithCloudBindingsAsync(
    {
      CLOUD_DEPLOYMENT_ID: "probe-product",
      CLOUD_WEB_ORIGIN: "https://example.test",
      NEXT_PUBLIC_APP_URL: "https://cloud.example.test",
      NEXT_PUBLIC_API_URL: "https://api.example.test",
      STEWARD_TENANT_ID: "probe-product",
      CLOUD_PUBLIC_SERVICE_NAME: "Probe Product",
      R2_PUBLIC_HOST: host,
      NEXT_PUBLIC_ASSETS_CDN_URL: "https://assets.example.test",
      SENDGRID_FROM_EMAIL: "noreply@example.test",
      CLOUD_BILLING_URL: "https://cloud.example.test/cloud/billing",
      ...(options.environment ? { ENVIRONMENT: options.environment } : {}),
    },
    () =>
      handleGenericOAuthCallback(
        new Request(
          `https://api.example.test/api/v1/oauth/${platform}/callback?code=synthetic-code&state=11111111-1111-4111-8111-111111111111`,
        ),
        { params: Promise.resolve({ platform }) },
      ),
  );
};
beforeEach(() => {
  providerCalls = 0;
  callbackRedirectUrl = "/cloud/connectors";
});
for (const host of ["", "blob.example.test:65536"]) {
  test(`invalid product host ${host || "missing"} redirects to failure before OAuth code exchange`, async () => {
    const response = await request(host);
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("location") ?? "");
    expect(target.origin).toBe("https://cloud.example.test");
    expect(target.searchParams.has("github_error")).toBe(true);
    expect(target.searchParams.has("github_connected")).toBe(false);
    expect(providerCalls).toBe(0);
  });
}
test("valid product callback exchanges once and returns a connected receipt", async () => {
  const response = await request("blob.example.test:8443");
  expect(response.status).toBe(302);
  const target = new URL(response.headers.get("location") ?? "");
  expect(target.origin).toBe("https://cloud.example.test");
  expect(target.searchParams.get("github_connected")).toBe("true");
  expect(target.searchParams.get("connection_id")).toBe("connection-1");
  expect(target.searchParams.has("github_error")).toBe(false);
  expect(providerCalls).toBe(1);
});

test("Google OAuth returns directly to Network /connect doors and rejects open redirects", async () => {
  for (const origin of [
    "https://ntwrk.party",
    "https://friends.help",
    "https://slop.date",
    "https://peon.biz",
  ]) {
    expect(
      resolveNetworkConnectReturnUrl(
        `${origin}/connect?connected=google`,
        "google",
        "production",
      )?.href,
    ).toBe(`${origin}/connect?connected=google`);
  }

  for (const stagingOrigin of [
    "https://ntwrk-party-staging.pages.dev",
    "https://friends-help-staging.pages.dev",
    "https://slop-date-staging.pages.dev",
    "https://peon-biz-staging.pages.dev",
  ]) {
    expect(
      resolveNetworkConnectReturnUrl(
        `${stagingOrigin}/connect?connected=google`,
        "google",
        "staging",
      )?.href,
    ).toBe(`${stagingOrigin}/connect?connected=google`);
    // Staging Pages doors MUST be rejected in production AND when ENVIRONMENT is omitted (fail closed)
    expect(
      resolveNetworkConnectReturnUrl(
        `${stagingOrigin}/connect?connected=google`,
        "google",
        "production",
      ),
    ).toBeNull();
    expect(
      resolveNetworkConnectReturnUrl(
        `${stagingOrigin}/connect?connected=google`,
        "google",
        undefined,
      ),
    ).toBeNull();
  }

  // Non-/connect paths, non-Google platforms, http, credentials, ports, hashes, and untrusted origins MUST be rejected
  expect(
    resolveNetworkConnectReturnUrl(
      "https://ntwrk.party/other",
      "google",
      "staging",
    ),
  ).toBeNull();
  expect(
    resolveNetworkConnectReturnUrl(
      "https://ntwrk.party/connect?connected=google",
      "github",
      "staging",
    ),
  ).toBeNull();
  expect(
    resolveNetworkConnectReturnUrl(
      "https://evil.example/connect?connected=google",
      "google",
      "staging",
    ),
  ).toBeNull();
  expect(
    resolveNetworkConnectReturnUrl(
      "http://ntwrk.party/connect",
      "google",
      "staging",
    ),
  ).toBeNull();
  expect(
    resolveNetworkConnectReturnUrl(
      "https://ntwrk.party/connect#frag",
      "google",
      "staging",
    ),
  ).toBeNull();

  // End-to-end callback redirect on staging preserves /connect?connected=google without leaking proof
  callbackRedirectUrl =
    "https://ntwrk-party-staging.pages.dev/connect?connected=google";
  const stagingRes = await request("blob.example.test:8443", {
    platform: "google",
    environment: "staging",
  });
  expect(stagingRes.status).toBe(302);
  const stagingTarget = new URL(stagingRes.headers.get("location") ?? "");
  expect(stagingTarget.origin).toBe("https://ntwrk-party-staging.pages.dev");
  expect(stagingTarget.pathname).toBe("/connect");
  expect(stagingTarget.searchParams.get("connected")).toBe("google");
  expect(stagingTarget.searchParams.get("google_connected")).toBe("true");
  expect(stagingTarget.searchParams.get("connection_id")).toBe("connection-1");
  expect(stagingTarget.searchParams.has("proof")).toBe(false);

  // In production, staging Pages door falls back safely to /cloud/connectors
  const prodBlockedRes = await request("blob.example.test:8443", {
    platform: "google",
    environment: "production",
  });
  expect(prodBlockedRes.status).toBe(302);
  const prodBlockedTarget = new URL(
    prodBlockedRes.headers.get("location") ?? "",
  );
  expect(prodBlockedTarget.origin).toBe("https://cloud.example.test");
  expect(prodBlockedTarget.pathname).toBe("/cloud/connectors");
});
