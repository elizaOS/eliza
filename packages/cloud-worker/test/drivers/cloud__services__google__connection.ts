// spec/cloud/services/google/connection.md, "Story: Connect my Google account with the access I chose"; spec/cloud/services/google/connection.md, "Story: See my Google connection as the cloud holds it"; spec/cloud/services/google/connection.md, "Story: Disconnect it"
import { deploymentLayer, parseProfile } from "@elizaos/cloud";
import { ConfigProvider, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Driver, Options } from "../../gen/cloud__services__google__connection.conformance.ts";
import type { Connection, Event, GoogleScope } from "../../gen/cloud__services__google__connection.ts";
import { sealTokens } from "../../src/providers/google.vibe";
import { connectionColumns, connectionRows, disconnectGrant, storeGrant } from "../../src/services/google/grant-access.vibe";
import { loadRow, stepRow } from "../../src/store/rows.vibe";
import { startFakeServer } from "../support/fakes.ts";
import { identityDriverLedger, within } from "../support/ledger.ts";
import { secrets, testProfile } from "../support/profile.ts";

const auth = "https://www.googleapis.com/auth/";
const scopeUrl: Readonly<Record<GoogleScope, string>> = {
  ScopeOpenId: "openid",
  ScopeUserinfoEmail: `${auth}userinfo.email`,
  ScopeUserinfoProfile: `${auth}userinfo.profile`,
  ScopeCalendarReadonly: `${auth}calendar.readonly`,
  ScopeCalendarEvents: `${auth}calendar.events`,
  ScopeCalendar: `${auth}calendar`,
  ScopeGmailMetadata: `${auth}gmail.metadata`,
  ScopeGmailReadonly: `${auth}gmail.readonly`,
  ScopeGmailCompose: `${auth}gmail.compose`,
  ScopeGmailModify: `${auth}gmail.modify`,
  ScopeGmailSend: `${auth}gmail.send`,
};

const keys = ["a", "b"];
const cloud = identityDriverLedger();
const server = await startFakeServer();
server.mount("/google/", (request) => (request.path === "/revoke" ? { status: 200, body: {} } : undefined));
const profile = await Effect.runPromise(parseProfile(testProfile(server.url)));
const deployment = deploymentLayer(profile, "staging").pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(secrets))));
const googleContext = Layer.mergeAll(deployment, FetchHttpClient.layer);

const connectionId = (key: string) => `conn-${key}`;
const ownerOf = (key: string) => ({ organizationId: `org-${key}`, userId: cloud.person(key) });

async function observe(key: string): Promise<Connection> {
  const done = await cloud.run(within((tx) => loadRow(tx, connectionRows, connectionId(key), false)));
  if (done.kind === "failed") throw new Error(`reading the connection failed with ${done.tag}`, { cause: done.error });
  return done.value.state;
}

async function dispatch(key: string, event: Event): Promise<"accepted" | "refused"> {
  const id = connectionId(key);
  const who = ownerOf(key);
  const before = await observe(key);
  if (event.type === "receiveGrant") {
    const done = await cloud.run(within((tx) => Effect.provide(storeGrant(tx, {
      connectionId: id,
      owner: who,
      subject: event.subject,
      email: event.subject === "" ? "" : `${event.subject}@example.com`,
      grantedScopes: event.granted.map((scope) => scopeUrl[scope]),
      tokens: {
        accessToken: "access-token",
        refreshToken: event.refreshable ? "refresh-token" : "",
        expiresAt: before.now + event.lifetime,
      },
      now: before.now,
    }), deployment)));
    if (done.kind === "done") return "accepted";
    if (done.tag === "Rejected") return "refused";
    throw new Error(`storing a grant failed with ${done.tag}`, { cause: done.error });
  }
  if (event.type === "disconnect") {
    cloud.at(before.now);
    const done = await cloud.run(Effect.provide(disconnectGrant(who, id, "owner"), googleContext));
    if (done.kind === "failed") {
      if (done.tag === "Refused") return "refused";
      throw new Error(`disconnecting failed with ${done.tag}`, { cause: done.error });
    }
    const after = await observe(key);
    return JSON.stringify(after) === JSON.stringify(before) ? "refused" : "accepted";
  }
  const done = await cloud.run(within((tx) => Effect.provide(Effect.gen(function* () {
    const loaded = yield* loadRow(tx, connectionRows, id, true);
    const current = loaded.state;
    const sealed = event.type === "accountResult" && event.success && !event.subjectHeld && current.exchange.tag === "Exchanged"
      ? yield* sealTokens({ accessToken: "access-token", refreshToken: current.exchange.refreshable ? "refresh-token" : "", expiresAt: current.exchange.accessUntil })
      : event.type === "finishRefresh" && event.answer === "Refreshed" && current.tokens.tag === "SealedTokens"
        ? yield* sealTokens({ accessToken: "access-token", refreshToken: current.tokens.hasRefreshToken ? "refresh-token" : "", expiresAt: current.now + event.lifetime })
        : undefined;
    return yield* stepRow(tx, connectionRows, id, { at: 0, event }, (state) => ({
      ...connectionColumns({
        organization_id: who.organizationId,
        user_id: who.userId,
        subject: state.subject,
        email: state.subject === "" ? "" : `${state.subject}@example.com`,
        granted_scopes: JSON.stringify(state.scopes.map((scope) => scopeUrl[scope])),
        ...(sealed !== undefined ? { tokens: sealed } : {}),
        ...(event.type === "accountResult" && state.status === "Active" ? { linked_at: state.now } : {}),
      })(state),
      ...(state.status === "Pending" ? { expires_at: state.stateExpiresAt } : {}),
      ...(state.refreshing ? { refreshing_until: state.now + 15_000 } : {}),
    }));
  }), deployment)));
  if (done.kind === "done") return "accepted";
  if (done.tag === "Rejected") return "refused";
  throw new Error(`stepping the connection failed with ${done.tag}`, { cause: done.error });
}

export const driver: Driver & AsyncDisposable = {
  reset: () => cloud.resetPeople(keys),
  dispatch,
  observe,
  [Symbol.asyncDispose]: async () => {
    await Promise.all([cloud.dispose(), server.close()]);
  },
};

export const options: Options = { keys };
