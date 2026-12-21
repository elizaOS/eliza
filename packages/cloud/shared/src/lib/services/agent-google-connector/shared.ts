import type { GoogleGmailAttachment } from "@elizaos/plugin-google-workspace/types";
// Coordinates cloud service shared behavior behind route handlers.
import { and, eq } from "drizzle-orm";
import { dbRead } from "../../../db/client";
import { authorizePersonalGoogleContextRead } from "../../../db/repositories/personal-google-context-consent";
import { platformCredentials } from "../../../db/schemas/platform-credentials";
import { boundedProviderFetch } from "../../utils/bounded-provider-fetch";
import type { GmailMessageLink } from "../../utils/gmail-mime-text";
import { GoogleApiError, googleFetchWithToken } from "../../utils/google-mcp-shared";
import { NO_FOLLOW_REDIRECT, withoutRedirects } from "../../utils/no-redirect-fetch";
import { oauthService } from "../oauth";
import { getPreferredActiveConnection } from "../oauth/oauth-service";
import { getProvider, isProviderConfigured } from "../oauth/provider-registry";
import type { OAuthConnectionRole } from "../oauth/types";
import { googlePersonalContextConsent } from "../shared-runtime/shared-google-consent";

const DEFAULT_GOOGLE_CONNECTOR_CAPABILITIES = [
  "google.basic_identity",
  "google.calendar.read",
  "google.gmail.triage",
  "google.gmail.send",
] as const;

export type AgentGoogleCapability =
  | "google.basic_identity"
  | "google.calendar.read"
  | "google.calendar.write"
  | "google.gmail.triage"
  | "google.gmail.send"
  | "google.gmail.manage"
  | "google.gmail.drafts"
  | "google.gmail.mailbox";

export interface ManagedGoogleConnectorStatus {
  provider: "google";
  side: OAuthConnectionRole;
  mode: "cloud_managed";
  configured: boolean;
  connected: boolean;
  reason: "connected" | "disconnected" | "config_missing" | "token_missing" | "needs_reauth";
  identity: Record<string, unknown> | null;
  grantedCapabilities: AgentGoogleCapability[];
  grantedScopes: string[];
  expiresAt: string | null;
  hasRefreshToken: boolean;
  connectionId: string | null;
  linkedAt: string | null;
  lastUsedAt: string | null;
}

export interface ManagedGoogleCalendarEvent {
  externalId: string;
  calendarId: string;
  title: string;
  description: string;
  location: string;
  status: string;
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  timezone: string | null;
  htmlLink: string | null;
  conferenceLink: string | null;
  /**
   * Google's event revision, passed through unchanged. Send it back as
   * `If-Match` on PATCH/DELETE to refuse a change to a newer revision (412).
   */
  etag: string | null;
  organizer: Record<string, unknown> | null;
  attendees: Array<{
    email: string | null;
    displayName: string | null;
    responseStatus: string | null;
    self: boolean;
    organizer: boolean;
    optional: boolean;
  }>;
  metadata: Record<string, unknown>;
}

export interface ManagedGoogleCalendarSummary {
  calendarId: string;
  summary: string;
  description: string | null;
  primary: boolean;
  accessRole: string;
  backgroundColor: string | null;
  foregroundColor: string | null;
  timeZone: string | null;
  selected: boolean;
}

export interface ManagedGoogleGmailMessage {
  externalId: string;
  threadId: string;
  subject: string;
  from: string;
  fromEmail: string | null;
  replyTo: string | null;
  to: string[];
  cc: string[];
  snippet: string;
  receivedAt: string;
  isUnread: boolean;
  /** Paperclip hint (multipart/mixed container or a named part); not an attachment inventory. */
  hasAttachments?: boolean;
  isImportant: boolean;
  likelyReplyNeeded: boolean;
  triageScore: number;
  triageReason: string;
  labels: string[];
  htmlLink: string | null;
  metadata: Record<string, unknown>;
}

export interface ManagedGoogleGmailReadResult {
  attachments?: GoogleGmailAttachment[];
  message: ManagedGoogleGmailMessage;
  bodyText: string;
  bodyHtml: string | null;
  bodyHtmlStatus: "available" | "none" | "too-large" | "owner-only";
  /** Inert http(s) anchors from the HTML parts; clients review them before opening. */
  links?: GmailMessageLink[];
}

export interface ManagedGoogleGmailSearchResult {
  supportsSpamTrash: boolean;
  nextPageToken?: string | null;
  messages: ManagedGoogleGmailMessage[];
  /**
   * Gmail mailbox historyId read before a search page. When two pages of one
   * search report different values, the mailbox changed between them.
   */
  mailboxHistoryId?: string;
  syncedAt: string;
}

export interface ManagedGoogleGmailSubscriptionHeader {
  messageId: string;
  threadId: string;
  receivedAt: string;
  subject: string;
  fromDisplay: string;
  fromEmail: string | null;
  listId: string | null;
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
  snippet: string;
  labels: string[];
}

export interface ManagedGoogleGmailSubscriptionHeadersResult {
  headers: ManagedGoogleGmailSubscriptionHeader[];
  syncedAt: string;
}

export class AgentGoogleConnectorError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AgentGoogleConnectorError";
  }
}

export type GoogleConnectionRow = typeof platformCredentials.$inferSelect;

type ManagedGoogleConnectorDeps = {
  dbRead: {
    select: typeof dbRead.select;
  };
  oauthService: {
    listConnections: typeof oauthService.listConnections;
    getValidToken: typeof oauthService.getValidToken;
    getValidTokenByPlatformWithConnectionId: typeof oauthService.getValidTokenByPlatformWithConnectionId;
    initiateAuth: typeof oauthService.initiateAuth;
    revokeConnection: typeof oauthService.revokeConnection;
  };
};

export const managedGoogleConnectorDeps: ManagedGoogleConnectorDeps = {
  dbRead,
  oauthService,
};

export function fail(status: number, message: string): never {
  throw new AgentGoogleConnectorError(status, message);
}

export function normalizeCapabilities(
  requested?: readonly AgentGoogleCapability[],
): AgentGoogleCapability[] {
  const source = requested ?? DEFAULT_GOOGLE_CONNECTOR_CAPABILITIES;
  const normalized = [...new Set(source)];
  return normalized.includes("google.basic_identity")
    ? normalized
    : ["google.basic_identity", ...normalized];
}

export function capabilitiesToScopes(capabilities: readonly AgentGoogleCapability[]): string[] {
  const scopes = new Set<string>([
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ]);

  for (const capability of normalizeCapabilities(capabilities)) {
    if (capability === "google.calendar.read") {
      scopes.add("https://www.googleapis.com/auth/calendar.readonly");
    }
    if (capability === "google.calendar.write") {
      scopes.add("https://www.googleapis.com/auth/calendar.events");
    }
    if (capability === "google.gmail.triage") {
      scopes.add("https://www.googleapis.com/auth/gmail.readonly");
    }
    if (capability === "google.gmail.send") {
      scopes.add("https://www.googleapis.com/auth/gmail.send");
    }
    if (capability === "google.gmail.drafts")
      scopes.add("https://www.googleapis.com/auth/gmail.compose");
    if (capability === "google.gmail.mailbox")
      scopes.add("https://www.googleapis.com/auth/gmail.modify");
    if (capability === "google.gmail.manage") {
      scopes.add("https://www.googleapis.com/auth/gmail.modify");
      scopes.add("https://www.googleapis.com/auth/gmail.settings.basic");
    }
  }

  return [...scopes];
}

function scopesToCapabilities(scopes: readonly string[]): AgentGoogleCapability[] {
  const granted = new Set(scopes);
  const capabilities: AgentGoogleCapability[] = [];
  const hasIdentity =
    granted.has("openid") ||
    granted.has("email") ||
    granted.has("profile") ||
    granted.has("https://www.googleapis.com/auth/userinfo.email") ||
    granted.has("https://www.googleapis.com/auth/userinfo.profile");
  if (hasIdentity) {
    capabilities.push("google.basic_identity");
  }
  if (
    granted.has("https://www.googleapis.com/auth/calendar.readonly") ||
    granted.has("https://www.googleapis.com/auth/calendar.events") ||
    granted.has("https://www.googleapis.com/auth/calendar")
  ) {
    capabilities.push("google.calendar.read");
  }
  if (
    granted.has("https://www.googleapis.com/auth/calendar.events") ||
    granted.has("https://www.googleapis.com/auth/calendar")
  ) {
    capabilities.push("google.calendar.write");
  }
  if (
    granted.has("https://www.googleapis.com/auth/gmail.metadata") ||
    granted.has("https://www.googleapis.com/auth/gmail.readonly") ||
    granted.has("https://www.googleapis.com/auth/gmail.modify") ||
    granted.has("https://www.googleapis.com/auth/gmail.compose")
  ) {
    capabilities.push("google.gmail.triage");
  }
  if (
    granted.has("https://www.googleapis.com/auth/gmail.compose") ||
    granted.has("https://www.googleapis.com/auth/gmail.modify")
  )
    capabilities.push("google.gmail.drafts");
  if (granted.has("https://www.googleapis.com/auth/gmail.modify"))
    capabilities.push("google.gmail.mailbox");
  if (granted.has("https://www.googleapis.com/auth/gmail.send")) {
    capabilities.push("google.gmail.send");
  }
  if (
    granted.has("https://www.googleapis.com/auth/gmail.modify") &&
    granted.has("https://www.googleapis.com/auth/gmail.settings.basic")
  ) {
    capabilities.push("google.gmail.manage");
  }
  return normalizeCapabilities(capabilities);
}

async function getConnectionRow(
  organizationId: string,
  connectionId: string,
): Promise<GoogleConnectionRow | null> {
  const [row] = await managedGoogleConnectorDeps.dbRead
    .select()
    .from(platformCredentials)
    .where(
      and(
        eq(platformCredentials.organization_id, organizationId),
        eq(platformCredentials.id, connectionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function getScopedGoogleConnections(args: {
  organizationId: string;
  userId: string;
  side: OAuthConnectionRole;
}) {
  return managedGoogleConnectorDeps.oauthService.listConnections({
    organizationId: args.organizationId,
    userId: args.userId,
    platform: "google",
    connectionRole: args.side,
  });
}

async function getActiveGoogleConnectionRecord(args: {
  organizationId: string;
  userId: string;
  side: OAuthConnectionRole;
}) {
  const connections = await getScopedGoogleConnections(args);
  const activeConnection = getPreferredActiveConnection(connections, args.userId, args.side);
  const latestConnection = connections[0] ?? null;
  const activeRow = activeConnection
    ? await getConnectionRow(args.organizationId, activeConnection.id)
    : null;
  const latestRow =
    latestConnection && latestConnection.id !== activeConnection?.id
      ? await getConnectionRow(args.organizationId, latestConnection.id)
      : activeRow;

  return {
    connections,
    activeConnection,
    latestConnection,
    activeRow,
    latestRow,
  };
}

type ManagedGoogleConnectionScope = {
  organizationId: string;
  userId: string;
  side: OAuthConnectionRole;
  grantId?: string;
  /** Set by the personal-context read port, never used as authorization by itself. */
  personalContextRead?: true;
};

async function requirePersonalGoogleContextRead(args: ManagedGoogleConnectionScope): Promise<void> {
  if (!args.personalContextRead) return;
  if (
    args.side !== "owner" ||
    !args.grantId ||
    !(await authorizePersonalGoogleContextRead({
      organizationId: args.organizationId,
      userId: args.userId,
      grantId: args.grantId,
    }))
  ) {
    fail(409, "Selected personal Google context is no longer authorized.");
  }
}

export async function getGoogleAccessToken(
  args: ManagedGoogleConnectionScope,
): Promise<{ accessToken: string; connectionId: string }> {
  try {
    await requirePersonalGoogleContextRead(args);
    if (args.grantId) {
      const connection = (
        await getScopedGoogleConnections({
          organizationId: args.organizationId,
          userId: args.userId,
          side: args.side,
        })
      ).find((candidate) => candidate.id === args.grantId);
      if (!connection) {
        fail(404, "Google connection not found.");
      }
      // Revoked grants never use cached tokens. Preserve legacy refresh of
      // expired grants; personal context additionally requires active status.
      if (
        connection.status === "revoked" ||
        (args.personalContextRead && connection.status !== "active")
      ) {
        fail(409, "Google connection is not active. Reconnect the selected account.");
      }
      const token = await managedGoogleConnectorDeps.oauthService.getValidToken({
        organizationId: args.organizationId,
        connectionId: connection.id,
        platform: "google",
      });
      // Token lookup/refresh can await a cache or provider. Recheck after it
      // settles so revocation during that wait cannot authorize dispatch.
      await requirePersonalGoogleContextRead(args);
      return {
        accessToken: token.accessToken,
        connectionId: connection.id,
      };
    }
    return await managedGoogleConnectorDeps.oauthService
      .getValidTokenByPlatformWithConnectionId({
        organizationId: args.organizationId,
        userId: args.userId,
        platform: "google",
        connectionRole: args.side,
      })
      .then((result) => ({
        accessToken: result.token.accessToken,
        connectionId: result.connectionId,
      }));
  } catch (error) {
    // A designed connector failure (e.g. 404 for an unknown grant) is already a
    // typed boundary error; preserve its distinct status rather than masking it
    // as a 409, so callers can tell "no such grant" from "token needs reauth".
    if (error instanceof AgentGoogleConnectorError) {
      throw error;
    }
    // error-policy:J1 translate an oauth token-fetch failure (no valid/refreshable Google token) into a 409 needs-reauth boundary error
    const message = error instanceof Error ? error.message : String(error);
    fail(409, message);
  }
}

export async function googleFetch(
  args: ManagedGoogleConnectionScope & {
    url: string;
    options?: RequestInit;
    maxResponseBytes?: number;
  },
): Promise<Response> {
  const { accessToken } = await getGoogleAccessToken(args);
  try {
    if (args.maxResponseBytes !== undefined) {
      const response = await boundedProviderFetch(
        args.url,
        {
          ...args.options,
          redirect: NO_FOLLOW_REDIRECT,
          headers: { ...args.options?.headers, Authorization: `Bearer ${accessToken}` },
        },
        {
          provider: "google",
          timeoutMs: 30000,
          maxResponseBytes: args.maxResponseBytes,
          // Never follow a redirect with the bearer token: a 3xx rejects (502).
          fetchImpl: withoutRedirects(),
        },
      );
      if (!response.ok) fail(502, "Google request failed.");
      return response;
    }
    return await googleFetchWithToken(accessToken, args.url, args.options);
  } catch (error) {
    // An If-Match the event no longer matches is the caller's stale revision, not an outage.
    if (error instanceof GoogleApiError && error.status === 412)
      fail(412, "The event changed since it was read. Read it again before changing it.");
    // error-policy:J1 translate a Google API transport/timeout failure into a 502 boundary error
    fail(502, error instanceof Error ? error.message : String(error));
  }
}

function shapeConnectedStatus(
  side: OAuthConnectionRole,
  connection: NonNullable<Awaited<ReturnType<typeof getScopedGoogleConnections>>[number]>,
  row: GoogleConnectionRow | null,
): ManagedGoogleConnectorStatus {
  const connected = connection.status === "active";
  const reason = connected
    ? "connected"
    : connection.status === "expired" || connection.status === "error"
      ? "needs_reauth"
      : "disconnected";

  return {
    provider: "google",
    side,
    mode: "cloud_managed",
    configured: true,
    connected,
    reason,
    identity: {
      id: connection.platformUserId,
      email: connection.email ?? null,
      name: connection.displayName ?? connection.username ?? null,
      avatarUrl: connection.avatarUrl ?? null,
    },
    grantedCapabilities: scopesToCapabilities(connection.scopes),
    grantedScopes: [...connection.scopes],
    expiresAt: row?.token_expires_at?.toISOString() ?? null,
    hasRefreshToken: Boolean(row?.refresh_token_secret_id),
    connectionId: connection.id,
    linkedAt: connection.linkedAt.toISOString(),
    lastUsedAt: connection.lastUsedAt?.toISOString() ?? null,
  };
}

function emptyStatus(side: OAuthConnectionRole, configured: boolean): ManagedGoogleConnectorStatus {
  return {
    provider: "google",
    side,
    mode: "cloud_managed",
    configured,
    connected: false,
    reason: configured ? "disconnected" : "config_missing",
    identity: null,
    grantedCapabilities: [],
    grantedScopes: [],
    expiresAt: null,
    hasRefreshToken: false,
    connectionId: null,
    linkedAt: null,
    lastUsedAt: null,
  };
}

export async function getManagedGoogleConnectorStatus(
  args: ManagedGoogleConnectionScope,
): Promise<ManagedGoogleConnectorStatus> {
  await requirePersonalGoogleContextRead(args);
  const provider = getProvider("google");
  const configured = provider ? isProviderConfigured(provider) : false;

  if (!configured) {
    return emptyStatus(args.side, false);
  }

  if (args.grantId) {
    const connection =
      (
        await getScopedGoogleConnections({
          organizationId: args.organizationId,
          userId: args.userId,
          side: args.side,
        })
      ).find((candidate) => candidate.id === args.grantId) ?? null;
    if (!connection) {
      fail(404, "Google connection not found.");
    }
    const row = await getConnectionRow(args.organizationId, connection.id);
    return shapeConnectedStatus(args.side, connection, row);
  }

  const { activeConnection, latestConnection, activeRow, latestRow } =
    await getActiveGoogleConnectionRecord(args);
  const currentConnection = activeConnection ?? latestConnection ?? null;
  const currentRow = activeRow ?? latestRow ?? null;

  if (!currentConnection) {
    return emptyStatus(args.side, true);
  }

  return shapeConnectedStatus(args.side, currentConnection, currentRow);
}

export async function listManagedGoogleConnectorAccounts(args: {
  organizationId: string;
  userId: string;
  side?: OAuthConnectionRole;
}): Promise<ManagedGoogleConnectorStatus[]> {
  const sides: OAuthConnectionRole[] = args.side ? [args.side] : ["owner", "agent"];
  const results: ManagedGoogleConnectorStatus[] = [];

  for (const side of sides) {
    const connections = await getScopedGoogleConnections({
      organizationId: args.organizationId,
      userId: args.userId,
      side,
    });

    for (const connection of connections) {
      const row = await getConnectionRow(args.organizationId, connection.id);
      results.push(shapeConnectedStatus(side, connection, row));
    }
  }

  return results;
}

export async function initiateManagedGoogleConnection(args: {
  organizationId: string;
  userId: string;
  side: OAuthConnectionRole;
  redirectUrl?: string;
  allowCustomRedirectUrl?: boolean;
  capabilities?: AgentGoogleCapability[];
  scopes?: string[];
  personalContextPurpose?: "personal_google_context_v1";
}) {
  const requestedCapabilities = args.personalContextPurpose
    ? normalizeCapabilities([
        "google.basic_identity",
        "google.gmail.triage",
        "google.calendar.read",
      ])
    : normalizeCapabilities(args.capabilities);
  const effectiveRedirectUrl = args.personalContextPurpose
    ? args.allowCustomRedirectUrl && args.redirectUrl
      ? args.redirectUrl
      : "/cloud/connectors"
    : args.redirectUrl;
  const requestedScopes =
    args.scopes && args.scopes.length > 0
      ? [...new Set(args.scopes)]
      : capabilitiesToScopes(requestedCapabilities);
  const auth = await managedGoogleConnectorDeps.oauthService.initiateAuth({
    organizationId: args.organizationId,
    userId: args.userId,
    platform: "google",
    redirectUrl: effectiveRedirectUrl,
    scopes: requestedScopes,
    connectionRole: args.personalContextPurpose ? "owner" : args.side,
    ...(args.personalContextPurpose
      ? { personalGoogleContext: googlePersonalContextConsent() }
      : {}),
  });
  return {
    provider: "google" as const,
    side: args.personalContextPurpose ? ("owner" as const) : args.side,
    mode: "cloud_managed" as const,
    requestedCapabilities,
    redirectUri: effectiveRedirectUrl ?? "/auth/success?platform=google",
    authUrl: auth.authUrl,
    ...(auth.state ? { state: auth.state } : {}),
  };
}

export async function disconnectManagedGoogleConnection(args: {
  organizationId: string;
  userId: string;
  side: OAuthConnectionRole;
  connectionId?: string | null;
}): Promise<void> {
  const connections = await getScopedGoogleConnections(args);
  let activeConnection: Awaited<ReturnType<typeof getScopedGoogleConnections>>[number] | null =
    null;
  if (args.connectionId !== null && args.connectionId !== undefined) {
    activeConnection =
      connections.find((connection) => connection.id === args.connectionId) ?? null;
    if (!activeConnection) {
      // An explicit id names one connection; revoking whatever happens to be
      // listed first instead would disconnect an unrelated account.
      fail(404, "Google connection not found.");
    }
  } else {
    activeConnection =
      getPreferredActiveConnection(connections, args.userId, args.side) ?? connections[0] ?? null;
    if (!activeConnection) {
      return;
    }
  }
  await managedGoogleConnectorDeps.oauthService.revokeConnection({
    organizationId: args.organizationId,
    connectionId: activeConnection.id,
  });
}
