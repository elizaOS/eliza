// Handles v1 cloud API v1 oauth generic callback route traffic with route-local auth expectations.

import { cache } from "@elizaos/cloud-shared/lib/cache/client";
import { getCloudDeployment } from "@elizaos/cloud-shared/lib/deployment/cloud-deployment";
import { getCloudAwareEnv } from "@elizaos/cloud-shared/lib/runtime/cloud-bindings";
import {
  getDefaultPlatformRedirectOrigins,
  LOOPBACK_REDIRECT_ORIGINS,
  resolveOAuthSuccessRedirectUrl,
} from "@elizaos/cloud-shared/lib/security/redirect-validation";
import { connectionEnforcementService } from "@elizaos/cloud-shared/lib/services/eliza-app";
import { invalidateOAuthState } from "@elizaos/cloud-shared/lib/services/oauth/invalidation";
import {
  getProvider,
  isProviderConfigured,
} from "@elizaos/cloud-shared/lib/services/oauth/provider-registry";
import { handleOAuth2Callback } from "@elizaos/cloud-shared/lib/services/oauth/providers";
import {
  clearOAuthSuccessParams,
  isOAuthSuccessLandingPath,
  mintOAuthSuccessProof,
} from "@elizaos/cloud-shared/lib/services/oauth/success-proof";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import { buildAppOAuthReturn, resolveAppOAuthReturn } from "./app-oauth-return";

const NETWORK_PROD_CONNECT_ORIGINS = new Set([
  "https://ntwrk.party",
  "https://friends.help",
  "https://slop.date",
  "https://peon.biz",
]);

const NETWORK_STAGING_CONNECT_ORIGINS = new Set([
  "https://ntwrk-party-staging.pages.dev",
  "https://friends-help-staging.pages.dev",
  "https://slop-date-staging.pages.dev",
  "https://peon-biz-staging.pages.dev",
]);

const NETWORK_NON_PROD_ENVIRONMENTS = new Set([
  "staging",
  "development",
  "test",
]);

/**
 * Strictly allows Network `/connect` browser return URLs after Google OAuth:
 * - Production doors are always allowed on exact `/connect` path.
 * - Staging Pages doors are allowed ONLY when `ENVIRONMENT` is explicitly
 *   `"staging"`, `"development"`, or `"test"` (fails closed when omitted or
 *   `"production"`).
 * - Rejects non-Google platforms, non-`/connect` paths, credentials, ports,
 *   hashes, and untrusted origins (zero open-redirect surface).
 */
export function resolveNetworkConnectReturnUrl(
  value: string | null | undefined,
  platform: string,
  environment: string | undefined,
): URL | null {
  if (!value || platform.toLowerCase() !== "google") return null;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.hash ||
      parsed.pathname !== "/connect"
    ) {
      return null;
    }
    if (NETWORK_PROD_CONNECT_ORIGINS.has(parsed.origin)) {
      return parsed;
    }
    const normalizedEnv = environment?.trim().toLowerCase();
    if (
      normalizedEnv !== undefined &&
      NETWORK_NON_PROD_ENVIRONMENTS.has(normalizedEnv) &&
      NETWORK_STAGING_CONNECT_ORIGINS.has(parsed.origin)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function appendParam(url: string, param: string): string {
  return url.includes("?") ? `${url}&${param}` : `${url}?${param}`;
}

export async function handleGenericOAuthCallback(
  request: Request,
  context: { params: Promise<{ platform: string }> },
): Promise<Response> {
  const { platform } = await context.params;
  const platformLower = platform.toLowerCase();
  const searchParams = new URL(request.url).searchParams;

  const baseUrl =
    getCloudAwareEnv().NEXT_PUBLIC_APP_URL || getCloudDeployment().appOrigin;
  const defaultRedirect = `${baseUrl}/cloud/connectors`;

  // Get provider configuration
  const provider = getProvider(platformLower);

  if (!provider) {
    logger.error(`[OAuth ${platform}] Unknown platform in callback`);
    return Response.redirect(
      appendParam(defaultRedirect, `oauth_error=unknown_platform`),
    );
  }

  // Check if provider uses generic routes
  if (!provider.useGenericRoutes) {
    logger.error(`[OAuth ${platform}] Callback received for legacy provider`);
    return Response.redirect(
      appendParam(defaultRedirect, `oauth_error=legacy_provider`),
    );
  }

  // Resolve an opt-in application return from cached state, never request redirect parameters.
  const state = searchParams.get("state");
  let appReturn: ReturnType<typeof resolveAppOAuthReturn> = null;
  let appReturnLookupFailed = false;
  if (state && /^[0-9a-f-]{36}$/i.test(state)) {
    try {
      appReturn = resolveAppOAuthReturn(
        await cache.get(`oauth2:${provider.id}:${state}`),
        provider.id,
        getCloudAwareEnv().APP_OAUTH_RETURN_URLS,
      );
    } catch {
      appReturnLookupFailed = true;
      logger.warn("[OAuth] Application return state unavailable");
    }
  }

  // Check if provider is configured
  if (!isProviderConfigured(provider)) {
    if (appReturn) {
      await cache.del(`oauth2:${provider.id}:${state}`);
      return Response.redirect(buildAppOAuthReturn(appReturn, "failed"));
    }
    logger.error(`[OAuth ${platform}] Provider not configured in callback`);
    return Response.redirect(
      appendParam(defaultRedirect, `oauth_error=not_configured`),
    );
  }

  // Handle OAuth errors from provider
  const error = searchParams.get("error");
  const errorDescription = searchParams.get("error_description");
  if (error) {
    if (appReturn) {
      await cache.del(`oauth2:${provider.id}:${state}`);
      return Response.redirect(buildAppOAuthReturn(appReturn, "denied"));
    }
    logger.warn(`[OAuth ${platform}] Authorization denied by user`, {
      error,
      errorDescription,
    });
    const errorParam = errorDescription
      ? `${platform}_error=${encodeURIComponent(error)}&${platform}_error_description=${encodeURIComponent(errorDescription)}`
      : `${platform}_error=${encodeURIComponent(error)}`;
    return Response.redirect(appendParam(defaultRedirect, errorParam));
  }

  // Get required parameters
  const code = searchParams.get("code");

  if (!code || !state) {
    if (appReturn) {
      await cache.del(`oauth2:${provider.id}:${state}`);
      return Response.redirect(buildAppOAuthReturn(appReturn, "failed"));
    }
    logger.error(`[OAuth ${platform}] Missing code or state in callback`);
    return Response.redirect(
      appendParam(defaultRedirect, `${platform}_error=missing_params`),
    );
  }

  logger.info(`[OAuth ${platform}] Processing callback`, {
    hasCode: !!code,
    hasState: !!state,
  });

  try {
    // Validate redirect configuration before exchanging or storing credentials.
    const allowedAbsoluteOrigins = [
      ...getDefaultPlatformRedirectOrigins(),
      ...LOOPBACK_REDIRECT_ORIGINS,
    ];

    const result = await handleOAuth2Callback(provider, code, state);
    // A completed provider exchange is also authoritative if the preliminary cache read failed.
    if (appReturnLookupFailed)
      appReturn = resolveAppOAuthReturn(
        { ...result, providerId: provider.id, createdAt: Date.now() },
        provider.id,
        getCloudAwareEnv().APP_OAUTH_RETURN_URLS,
      );
    if (appReturn && result.redirectUrl !== appReturn.source)
      throw new Error("OAuth return binding changed");

    const networkConnectReturn = appReturn
      ? null
      : resolveNetworkConnectReturnUrl(
          result.redirectUrl,
          platformLower,
          getCloudAwareEnv().ENVIRONMENT,
        );

    const { target: redirectTarget, rejected } = appReturn
      ? {
          target: new URL(
            buildAppOAuthReturn(appReturn, "connected", result.connectionId),
          ),
          rejected: false,
        }
      : networkConnectReturn
        ? {
            target: networkConnectReturn,
            rejected: false,
          }
        : resolveOAuthSuccessRedirectUrl({
            value: result.redirectUrl,
            baseUrl,
            fallbackPath: "/cloud/connectors",
            allowedAbsoluteOrigins,
          });

    if (rejected) {
      logger.error(
        `[OAuth ${platform}] SECURITY: Invalid redirect URL attempted`,
        {
          redirectUrl: result.redirectUrl,
          organizationId: result.organizationId,
          ip:
            request.headers.get("x-forwarded-for") ||
            request.headers.get("x-real-ip") ||
            "unknown",
        },
      );
    }

    // Replace only reserved OAuth success markers (known provider `*_connected`,
    // proof/platform/connection_id). Unrelated caller query state such as
    // `socket_connected` is preserved.
    if (!appReturn) {
      clearOAuthSuccessParams(redirectTarget);
      redirectTarget.searchParams.set(`${platformLower}_connected`, "true");
      redirectTarget.searchParams.set("platform", platformLower);
      redirectTarget.searchParams.set("connection_id", result.connectionId);
      // Proofs are only consumed by `/auth/success`. Do not attach transferable
      // tokens to dashboard/settings or other callback consumers that strip
      // markers but historically leave unknown query keys in history/Referer.
      if (isOAuthSuccessLandingPath(redirectTarget.pathname)) {
        const proof = await mintOAuthSuccessProof({
          platform: platformLower,
          connectionId: result.connectionId,
          organizationId: result.organizationId,
          userId: result.userId,
        });
        if (proof) {
          redirectTarget.searchParams.set("proof", proof);
        } else {
          // connection_id remains for sessioned ownership; without a mintable
          // ticket the success page cannot claim Connected from a proof alone.
          logger.error(
            `[OAuth ${platform}] success proof secret/ticket unavailable; /auth/success will require a browser session to verify connection_id`,
          );
        }
      }
    }
    const finalUrl = redirectTarget.toString();

    try {
      await Promise.all([
        invalidateOAuthState(
          result.organizationId,
          platformLower,
          result.userId,
        ),
        connectionEnforcementService.invalidateRequiredConnectionCache(
          result.organizationId,
          result.userId,
        ),
      ]);
    } catch (e) {
      logger.warn(`[OAuth ${platform}] Cache invalidation failed`, {
        error: String(e),
      });
    }

    logger.info(`[OAuth ${platform}] Callback successful`, {
      organizationId: result.organizationId,
      userId: result.userId,
      connectionId: result.connectionId,
      platformUserId: result.platformUserId,
    });

    return Response.redirect(finalUrl);
  } catch (error) {
    logger.error(`[OAuth ${platform}] Callback processing failed`, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });

    if (appReturn) {
      await cache.del(`oauth2:${provider.id}:${state}`);
      return Response.redirect(buildAppOAuthReturn(appReturn, "failed"));
    }
    const errorMessage =
      error instanceof Error
        ? encodeURIComponent(error.message)
        : "callback_failed";
    return Response.redirect(
      appendParam(defaultRedirect, `${platform}_error=${errorMessage}`),
    );
  }
}
