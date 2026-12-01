# @elizaos/cloud-api

The Eliza Cloud HTTP API: a Cloudflare Workers app (Hono router) that backs auth,
app/agent registration, inference routing, billing, MCP, A2A, domains, and container
deploys.

Runs on Cloudflare Workers with Hono. Start with `bun run --cwd packages/cloud/api dev`;
local bindings are derived from root .env/.env.local. Add routes in the file-based route
tree and run the package codegen script. The build script checks types; typecheck also
validates router and Worker bundling contracts.

`/api/v1/responses` is a synchronous adapter to the same chat authentication,
admission and billing owner. It preserves ordered text, image URLs, inline files
and function-call histories. Unsupported inputs (including stored response IDs,
streaming, hosted tools and explicit image detail) return `400` before admission.
Provider token limits remain `incomplete`; malformed provider output returns `503`.
Numeric tool arguments that the chat SDK cannot preserve are rejected explicitly.
The adapter does not persist Responses objects.

Delegated inference budgets are off by default. Apply shared migrations 0544–0545
before setting `INFERENCE_FUNDED_BUDGET_ADMISSION=true`. Keep strong revocation
enabled and configure the same `INFERENCE_FUNDING_BUDGET_SEAL_SECRET` on the
Worker and accounting hosts. Enroll an organization through the internal
`withInferencePolicyMutation({organizationIds, enable: true}, ...)` transaction.
All policy writers must use the managed mutation service; the database rejects
an unfenced change for an enrolled organization.
Under delegated durable admission, inference may reuse cached identity and funding snapshots. Every consumed
API-key decision checks the durable credential fence. Worker request limits use
the shared organization Durable Object, and paid provider work requires an
acknowledged durable lease/dispatch receipt before invocation. Post-response
accounting settles that same recoverable owner. Refusing stale funding snapshots
are rechecked against the published projection and primary before returning a
funding refusal; settlement also repairs the request's cached funding standing.
The fixed-price speech relay may use the delegated session lane. Hosts without a
Worker lifetime reserve synchronously against the primary.

The hosted read-only batch speech routes check standing in Redis once. A valid
observation lasts at most 60 seconds and ends earlier at credential or funding
expiry. A deployment with a distinct inference cache binds its stage's
`ELIZA_V3_INFERENCE_REDIS_URL` and `ELIZA_V3_INFERENCE_REDIS_TOKEN`.
Background account refresh continues to use the account service's own stores.
Before a paid vendor request, the Worker consumes a single-use permit
already held in that isolate. A cold isolate returns a retryable 503. It asks
the stage's Durable Object for more capacity after the response ends. Speech
served from the first-line audio cache needs no provider permit.

Configure `PUBLIC_INFERENCE_EXPOSURE_LIMITS` as a JSON object containing
`globalMicros`. Optional `accountMicros` and `providers` restrict an account
or a named physical supplier further. Each inherits the global amount when its
setting is absent. An explicit provider map admits only the names it contains.
Each live stage gives this API $5 of the $10 total daily unpaid-cost budget.
The separate v4 deployment holds the other $5. Amounts are positive integer millionths of a US dollar.
They bound outstanding and uncovered costs per UTC day across all isolates and
API keys. A lost isolate or settlement leaves its permit counted at full cost.
A matched supplier cost and confirmed collection on a server-unique operation
release the unused and covered parts of the reservation.
The receipt uses finalized purchased credits and paid-invoice allowance. Each
settlement can offset one permit. Promotional allowances leave the measured
supplier cost in the daily total. If billing fails after output, a measured
supplier charge still counts against the daily limit.

For ordinary text or client function tools, the background refresh reads the
OpenRouter model's physical endpoint tariffs, including cache and long-context
rates. The provider call carries the selected endpoint and its price limits.
A model with a customer-supplied key continues to use that key. Models with
unpriced inputs require separate supplier terms before a managed call can run.
Customer-free providers consume the stage's capacity for that organization.
Direct Cerebras Qwen and GPT OSS reserve both sides of the published context
window at their respective input and output token rates. This covers all
output permitted by the window.

Cartesia Ink batch transcription can reserve from the frames in a validated
PCM recording or the packet and timestamp bounds in a checksummed, single-stream
mono/stereo Ogg Opus recording. The Worker sends PCM with canonical WAV headers
and preserves the original Opus packets.
It reserves a whole credit for every started two seconds per channel at the
greater of the configured credit price and the highest published paid self-serve
rate. Other encodings require an enforced ceiling for the physical provider.

For ElevenLabs Multilingual v2, configure
`unitPricesMicros.elevenlabs.eleven_multilingual_v2` with a verified maximum
price per input character for the deployment account, including legacy overage.
The minimum accepted setting is 100 millionths of a dollar. The post-response
checker fetches authenticated voice metadata. Premade, generated, instant
cloned and account-owned private professional voices with base rates can use
this ceiling. Shared professional voices can carry a voice-specific multiplier.
[ElevenLabs custom voice rates](https://elevenlabs.io/docs/help-center/product/voices/voice-library/what-are-custom-rates-and-credit-multipliers)
and [ElevenLabs usage billing](https://elevenlabs.io/docs/help-center/account/general/what-is-the-price-for-usage-based-billing).

Other public speech dispatches require `maximumPerCallMicros[provider][operation]`
for `speech-to-text` or `text-to-speech`. Set an amount that covers all reachable
voices, formats, models and options under an enforceable supplier ceiling.
Cartesia describes Sonic character metering as approximate because preprocessing
can change credit usage. Sonic requires a certified operation ceiling.
[Cartesia credit metering](https://docs.cartesia.ai/pricing).

Conversational voice mints each signed session into its stage's
`HOSTED_VOICE_CONNECTIONS` namespace. Configure `hostedVoice.providerOpens`,
`pcmBytes`, `synthesisWireBytes`, and `conversationRequests` on the same
exposure policy. Cartesia requires a certified `hosted-voice-session` ceiling
covering the permitted realtime recognition and synthesis. Supported Fish models
reserve up to $15 per million synthesis bytes, including fallback and retries.
[Fish API rates](https://fish.audio/app/developers/).

Set `maximumPerCallMicros["agent-runtime"]["hosted-voice-session"]` for a
certified conversation backend. The backend ceiling must cover every model,
tool and retry it can invoke during the reserved conversation requests.
The control request reserves the supplier exposures and daily voice minutes.
The socket checks standing at each audio window and checks its remaining
supplier budget locally before each connection, frame or turn. A restarted
owner requires a fresh mint. Completed turns can refresh standing for the next
window after reply delivery. A continuous turn stops at the previous
observation's hard deadline.
An unconfigured bound declines dispatch. Configured bounds and spend limits
are stage-specific and must be verified before routing public traffic.

Migration 0553 also rejects an unfenced policy write in a repeatable-read or
serializable transaction with SQLSTATE `40001`. Restart that whole transaction
at `READ COMMITTED`, or obtain a valid managed mutation permit in the same
transaction for an organization-specific write. User standing and identity
changes always need `READ COMMITTED`: an older snapshot can hide a newly issued
key and its organization, even when every visible organization has a permit.
An older snapshot can also hide first enrollment after an advisory lock;
locking a missing authority row cannot make that snapshot current. PostgreSQL
treats `READ UNCOMMITTED` as `READ COMMITTED`, so the guard accepts it too.
Key association writes take shared user locks; standing and identity writes
hold the same locks exclusively while discovering affected organizations.
Canonical helpers acquire user locks before organization locks. Direct SQL
that takes these locks in another order can be retried after a deadlock; it
cannot skip the policy fence. Enroll a deployment only after its key and user
policy writers use the managed mutation helpers.

Fixed-price speech sessions may use the delegated path. Its refill amount is a
target, not a request limit: a larger session can claim the full available balance.
Request routes retain shared durable leases and can reclaim idle delegated funds.
Funds backing active requests remain reserved. Drain and reconcile all grants,
then use `disableInferenceBudgetAdmission` before turning off the mode.

Account deletion must also withdraw delegated policy before resource cleanup.
If an organization still has enabled authority after the global mode is turned
off, restore the mode and complete the ordinary reclaim/rollback first; deletion
fails closed until that acknowledgement succeeds. Already disabled authority
still requires confirmed API-key cache withdrawal. Completed nonfinancial policy
rows can then be removed with the mode on or off. Pending policy mutations and
any retained funding grants or receipts block final erasure. Financial-history
erasure requires its retained-audit owner and is not implemented by this cleanup.

The native metadata regression is opt-in. CI does not currently provision its
`INFERENCE_POLICY_TEST_POSTGRES_URL`; a green general pipeline is not proof that
it ran. Use an isolated loopback PostgreSQL QA role whose name starts with `qa_`,
set that variable, and run from the root:

```bash
bun --no-install --conditions=eliza-source test packages/cloud/shared/src/lib/services/inference-policy-account-deletion.postgres.integration.test.ts
```

The suite creates and removes a unique schema and loads migrations 0544–0545.
It must not point to a production database.

Authentication nonces, token revocations, voice session mappings and connection claims can use the
private `AUTHENTICATION_STATE` Durable Object binding with
protected deployment variable `CLOUD_AUTH_STATE_BACKEND=cloudflare`. The
canonical release validates this selection. The default remains `redis` until a
quiesced transfer preserves each live key's original expiration. A missing
selected binding fails closed; the host never falls back to Redis after activation.
The operator-only private-binding import preserves absolute expirations, rejects
conflicts, and closes permanently for a shard once it serves an auth operation.
Finish and verify imports before sending normal reads or writes to the target.
This does not replace rate limits, gateway queues, or other Redis state.

These additional private stores also default to `redis`:

| State                            | Protected release variable  |
| -------------------------------- | --------------------------- |
| Monthly download quotas          | `CLOUD_HF_EGRESS_BACKEND`   |
| Daily voice quotas               | `CLOUD_VOICE_USAGE_BACKEND` |
| Fixed and sliding rate limits    | `CLOUD_RATE_STATE_BACKEND`  |
| A2A tasks and organization index | `CLOUD_A2A_STATE_BACKEND`   |

Stop source writers and transfer complete state with original expiry before
selecting `cloudflare`. Imports reject conflicts and close permanently once
their owner serves normal operations. Rate counters retain carried requests;
voice and download quotas retain refunds and limits. A2A retains complete tasks
and index scores. Its update callbacks must be pure because version conflicts
retry them. Missing selected bindings fail closed. Other Redis domains remain
separate migration work.

## Public v3 staging API

The protected `staging-v3` release serves `api-v3-staging.eliza.app` from
`eliza-cloud-v3-api-staging`. A new Worker starts without routes, preview
URLs or schedules. The job verifies the existing zone, API route owners,
stage storage and admission bindings before attaching its single route.
General admission keeps its existing external Worker. The staging API owns
the UTC-day public capacity pool through `PUBLIC_INFERENCE_EXPOSURES`.
It then checks the exact deployed revision and the protected stage account.
The API-only result qualifies this API. The separate production release
still requires its existing staging API and Pages certification.

The protected staging environment supplies `ELIZA_V3_INFERENCE_REDIS_URL`
and `ELIZA_V3_INFERENCE_REDIS_TOKEN` for the dedicated read-only inference
projection and its background updates. General cache and account facilities
use their existing bindings.

## Development

Speech-only clients can use `/api/v1/voice/speech/consent`, `/session`, `/ws`,
and `/session/:sessionId/revoke` under that prefix. Enable only after qualifying
`VOICE_SPEECH_RELAY_ENABLED=true` and the `SPEECH_RELAY_SESSIONS` binding. This
does not move an agent, its model calls, tools, or history to Cloud. The scoped,
single-use capability expires 60 seconds after mint. Clients must close/revoke
it when the account changes and renew it explicitly after expiry. An internal
WebSocket subscribes to the existing organization revocation authority. API-key,
account, membership, session, and organization revocations close matching speech
sessions. Losing that internal socket also stops speech; no polling is required.
The speech flag enables these existing lifecycle writes without changing the
general inference authorization or snapshot-admission flags.

One Durable Object owns each session. It admits the server-enforced budget at
bootstrap: 60 seconds of 16 kHz mono PCM16 input and 4096 TTS characters. Audio
frames and TTS phrases do not query the database or repeat account/credit
admission. The canonical inference service uses monthly subscription allowance first for
subscribers; internal provider-cost reservation does not require prepaid user
credits. Existing durable inference leases retain uncertain provider costs
after interruption or a crash. Both STT and TTS reservations are marked dispatched
at bootstrap before any provider opens. A crash can therefore retain the full
reservation, including unused TTS. A live close, including barge-in, settles
TTS against the server-counted submitted characters; STT requires its matching
provider drain receipt.
`CARTESIA_STT_USD_PER_CREDIT` supplies the account
rate; streaming Ink-2 costs three credits per input second and Sonic one credit
per character. Bootstrap and final accounting can access the primary store.
Other inference and legacy batch speech routes retain their own admission paths.
Staging uses an explicit `CARTESIA_STT_USD_PER_CREDIT=0.000065` estimate: the highest
published self-serve overage rate ($65 per million provider credits) in the
[pricing page](https://www.cartesia.ai/pricing) and
[pricing documentation](https://docs.cartesia.ai/pricing), checked 2026-11-01.
This is an estimate for staging validation, not an assertion about a private
invoice. Production retains its existing configured account rate.

Cloud speech uses the shared Cartesia Ink turn-detection settings, just like
Direct speech. It does not replace them with a faster-ending profile. Eager-end
remains a distinct event; it is never promoted to a final transcript.
The streaming route bypasses the legacy SQL audio cache and does not replay
cached PCM. Its cache stores positive moderation verdicts, not synthesized
audio. Positive text moderation receipts use a 60-second, exact-input cache bound to
the tenant, model, policy revision and moderation credential. Skipped, warned,
degraded, or failed checks never enter that cache. Change
`CONTENT_SAFETY_POLICY_REVISION` when deployment policy changes.

Install dependencies with `bun install` at the repository root. Run from that root:

```bash
bun run --cwd packages/cloud/api build  # build
bun run --cwd packages/cloud/api test   # tests
```

## Independent native App Auth clients

Native clients are registered in `mobile_app_auth_clients`, linked to active,
approved `apps` rows. Each record holds a client ID, exact HTTPS callback,
enabled state and optional credential lifetime. The lifetime is an integer from
one day to 90 days, with a 30-day default. Client IDs must be unique. Aliases can share an app and callback when
their hosted return policy agrees. Unknown and disabled clients fail closed. The global mobile-auth
enable switch and environment binding still apply.

Disabling a registration stops native sign-in, renewal, private owner access
and its hosted/Android publication. General API keys already issued remain
subject to their existing revocation and expiry rules; disabling a client does
not revoke every key previously issued to it.

Auth has separate configuration boundaries. A Cloud exchange callback is not
necessarily the browser callback used by Google:

| Channel                   | Server-owned configuration                                                       | Consumer responsibility                                               |
| ------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Cloud credential exchange | `mobile_app_auth_clients` and an approved `apps` row                             | Client ID, environment and exact exchange callback                    |
| Google sign-in            | Steward tenant/app redirect registration and `STEWARD_OAUTH_APP_ERROR_REDIRECTS` | PKCE, state, optional Steward `authClientId`, browser return handling |
| Gmail connector consent   | `APP_OAUTH_RETURN_URLS`                                                          | App nonce and authenticated connection readback                       |
| Android verified links    | Database registration package and certificate fingerprints                       | Package, signing certificate and manifest URL filters                 |
| Hosted fallback           | The same database registration and Cloud callback resolver                       | Public callback URL, package and display name                         |

Request parameters can select these registrations; they cannot register a new
callback. App IDs in Cloud and client IDs in Steward belong to different stores
and must not be assumed interchangeable. No product repository is imported by
these shared mechanisms.

New platform clients use a dedicated, memberless publisher organization and an
active, approved app with an exact allowed callback and no live generated app
API key. Reviewed database changes authorize registration; a login user does not
own the publisher. Database guards prevent user membership and personal-account
deletion from disabling or deleting that publisher. A historical creator is
only optional audit metadata. Each customer's consent and
credential remain bound to that customer's user and organization. Use separate
registrations in staging and production. Validate the public
`/api/v1/app-auth/mobile/config` response for that client/environment/return URL
before shipping. The app can use an `app_url` homepage path on the registered HTTPS origin;
`allowed_origins` must contain the exact registered callback. The app UUID and server secrets must not be included in the
native configuration. Retain the existing S256 grant, inactive exchange, durable
receipt acknowledgment, self-revocation and account recovery contracts. `cloud:user`
is the existing broad user/organization capability, not a narrower permission claim.

Native registration lives in `mobile_app_auth_clients`. It binds a unique client
ID to an approved app, exact redirect URI, enabled state, credential lifetime,
optional Android package and fingerprints, and optional browser sign-in paths.
Only reviewed database changes can write this table. Normal releases do not
import the retired deployment registry or restore its historical clients.
Migrations and the original import receipt remain for recovery and audit. Client
IDs are independent of Android package names. The API, Digital Asset Links and
hosted fallback read the same rows, so changes take effect without a release.
Unknown or disabled clients fail closed. No deployment secret stores client
registration, and the app-creator API cannot create this authority.

Native password backup approval returns the user and organization IDs that the
approval covers. The registered-client readiness endpoint returns
`X-Password-Backup-Version: 2` when storage and this response contract are
available. Clients that bind a local vault to the organization require this
header and verify both IDs against the signed-in account before using the
approval.

For Android Credential Manager the same endpoint accepts `approval=native-google`
with the registered client, environment and redirect. It advertises version 3
only when the tenant registers that Android package and Google presenter for
this callback. The shared Android client requests a challenge with its
acknowledged device key. Steward verifies the linked account for that challenge
without opening a session. A verification returns the owner and organization.
A data operation receives one short-lived grant for its requested purpose.
Both flows use the existing encrypted snapshots and revision numbers.

### App-owned managed Google returns

App-owned connector callbacks use `APP_OAUTH_RETURN_URLS` for exact HTTPS
Gmail return addresses. The deployment owner sets this comma-separated Worker
binding separately for each environment; no application callback is shipped in
source. `keep_vars = true` preserves the configured allowlist during releases.
An unset allowlist disables app-owned returns. For example, a deployment may
allow `https://apps.example.org/reader/callback` and
`https://apps.example.org/planner/callback` without changing upstream code.
Initiation accepts the app nonce as the only `state`
query parameter and returns `appReturn: 2` when configured. The callback uses
server-owned state and returns only state/result plus `connectionId` on success.
The app must verify that connection through its authenticated connector list.
Denial retires state and creates no grant. Unknown state keeps existing recovery.
Google credentials and token refresh behavior are unchanged. The app domain's
callback assets and Android association must be deployed before live acceptance.

### Native in-app sign-in

Any registered native app can use email codes or Google with a verified HTTPS
App Link. The app supplies its configured callback and keeps its PKCE verifier
private. It redeems the Steward code, then exchanges the Steward session through
`POST /api/v1/app-auth/connect` (`flow: "mobile_pkce"`), `mobile/token` and
`mobile/ack`. Successful OAuth returns carry code and state only in the fragment.

Reusable synthetic callback vectors live in
`packages/app/test/fixtures/native-signin-callback.contract.json`. The Pages
fallback and Steward integration tests run these vectors. Consumer repositories
own their actual Android packages, callbacks, branding and acceptance tests.

Use `prompt=select_account` for a user gesture before the App Link and
`mfa=exchange` to finish a required second factor through the existing exchange
and MFA endpoints. An MFA-required response carries no session tokens.

Native Google sign-in with Play services can do the Cloud half in one call,
`POST /api/v1/app-auth/mobile/google`, and connect Gmail and Calendar in the
same step:

1. `POST /steward/auth/oauth/google/native/challenge` (as today) gives
   `challengeId`, `nonce` and `serverClientId`.
2. On the phone, Credential Manager returns an id_token carrying that nonce.
   `Identity.getAuthorizationClient().authorize(...)` with the connector scopes
   and `requestOfflineAccess(<serverClientId>, true)` returns a
   `serverAuthCode`. `GET /api/v1/app-auth/mobile/google` returns Cloud's
   `serverClientId` and `scopes`; it is Cloud's `GOOGLE_CLIENT_ID`, and it must
   be the same web client as Steward's `GOOGLE_CLIENT_ID`.
3. `POST /api/v1/app-auth/mobile/google` with
   `{clientId, environment, redirectUri, state, codeVerifier, deviceName?,
   steward: {clientId, challengeId, idToken, codeVerifier}, serverAuthCode?}`.
   Cloud verifies the identity with Steward (signed, with the caller's edge IP).
   It then syncs the Cloud user and organization and records the app
   connection. It issues and exchanges a mobile App Auth grant (same lineage,
   TTL and inactive-until-acknowledged key as `connect` + `mobile/token`) and
   stores the Google connection when the code belongs to the same Google
   account (`sub`) and the user owns the organization. Finally it revokes the
   temporary Steward session. The answer is
   `{success, status: "signed_in", credentialId, secret, expiresAt, scopes,
   acknowledgeBy, code, accountCreated, google?}`. `google` is
   `{connected: true, connectionId, email, scopes, refreshTokenIssued}` or
   `{connected: false, code}`; a Google failure never fails the sign-in. A
   second factor answers `{success: true, status: "mfa_required", mfa}` with no
   key.
4. `POST /api/v1/app-auth/mobile/ack` (as today) activates the key.

A phone replaces its own key before it expires, without a browser:

1. `POST /api/v1/app-auth/mobile/renew`, authenticated with the current
   acknowledged, unexpired `eliza_mobile_` key in `Authorization: Bearer`, in
   `X-API-Key`, or in both when they carry the same key (two different keys
   are refused with 401; `DELETE /api/v1/api-keys/current` reads the key the
   same way), with the strict JSON
   body `{clientId, environment, redirectUri, state, codeChallenge,
   codeChallengeMethod: "S256", deviceName?}` under the same field rules as the
   `mobile_pkce` approval. It answers `{success: true, code: "emac_…",
   codeType, expiresAt, expiresIn}`.
2. `POST /api/v1/app-auth/mobile/token` and `POST /api/v1/app-auth/mobile/ack`
   exchange and activate the new key exactly as after a sign-in. Both require
   the old key to still be active: a key revoked after step 1 gets no
   successor.
3. `DELETE /api/v1/api-keys/current` with the old key and the header
   `X-Renewed-Credential-Id: <credentialId of the new key>` (the id the token
   exchange returned) revokes the old key only. Until then both keys are
   valid.

The new grant copies the sign-in time (`mobile_app_auth_grants.session_started_at`;
a grant without it counts from `created_at`) and the sign-in's `session_id`,
and records the key that asked in `renewed_from_credential_id` (migration
`0573_mobile_app_auth_renewal_lineage`; apply it before deploying). Refusals
use the Cloud API error shape `{success: false, error, code}`: 401
`authentication_required` (key invalid, expired or revoked; two different
keys sent; client disabled or registered differently; or the key already has
an acknowledged successor), 403 `access_denied` (owner inactive, or the key
is no longer in the owner's open organization), 409 `renewal_window_closed`
(the sign-in is older than 180 days, or the key already lives until day 180;
sign in again), 429 `rate_limit_exceeded`, 503 `service_unavailable`
(retryable), and 400 `validation_error` for a malformed body.

No key of a sign-in outlives its 180-day cap: a renewed key lives one key
lifetime from its renewal or until day 180 of the sign-in, whichever is
earlier.

A key has one live successor, and a sign-in is revoked as a whole:

- A second `renew` by the same key while the first code is not yet
  acknowledged supersedes that code; only the newest can be redeemed.
- A `renew` by a key whose successor was already acknowledged means the key
  has two holders. It is refused with 401 and every key of the sign-in is
  revoked, so the phone must sign in again. After `ack` a client must use the
  new key and never renew with the old one.
- Revoking a device from the account (`DELETE
  /api/v1/app-auth/mobile/credentials/:id`) revokes every key of that sign-in.
- `DELETE /api/v1/api-keys/current` is a sign-out and revokes every key of the
  sign-in, keys renewed from the presented one included. It is step 3 above,
  and revokes only the presented key, when `X-Renewed-Credential-Id` names
  that key's acknowledged successor. A request without the header is also
  taken as step 3 during the two minutes after the successor's
  acknowledgement, for a client that revokes the old key at once without
  naming the new one; later, or naming any other credential, it is a sign-out.
  A header that is not a credential id is a 400 `validation_error`.
- So a copied key that renewed before the phone did ends when the phone signs
  out with the older key (the phone cannot name the copy's successor), when
  the phone next renews, when the owner revokes the device, or at the
  sign-in's cap. A client that retries step 3 later than two minutes after
  the acknowledgement must send the header, or it ends its own sign-in.
  Nothing ends the copy's key while the phone only uses the older key or lets
  it expire.

This needs no new setting beyond those above: `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET` on the API Worker and, on Steward,
`STEWARD_GOOGLE_NATIVE_CLIENT_IDS` mapping the Steward app client to the
Android OAuth client ids.

Native email sign-in is a six-digit code typed into the app:

- `POST /steward/auth/email/code/send` with `{email, tenantId?, captchaToken?}`
  answers `{ok: true, data: {expiresAt, codeLength: 6}}`. The email carries only
  the code (sign-in code template, no link); no link token is issued. The code
  is crypto-random, valid 10 minutes, stored only as an HMAC bound to the
  address and tenant, single use, replaced by a later send, and locked after 5
  wrong attempts. Limits: 30/min per IP, 5 per 10 minutes per address (shared
  with `/email/send`), 120/min per tenant. Errors: 400 (bad body, tenant email
  policy, captcha), 403 (email login disabled for the tenant, or an SSO-only
  domain), 404 (unknown tenant hint), 429, 502/503 (delivery).
- `POST /steward/auth/email/code/verify` with `{email, code, tenantId?}` answers
  the Steward session `{ok: true, token, refreshToken, expiresIn, user}` (or
  `{ok: true, mfaRequired: true, mfa, user}`), which the app passes as Bearer
  to `mobile_pkce` connect. Wrong or expired codes are 401; lockout and rate
  limits (10/min per IP, 5 per 10 minutes per tenant and address) are 429.
- `delivery: "code"` on `POST /steward/auth/email/send` remains as an older
  spelling of the code-only email under the same limits. Without it, that
  endpoint keeps sending the web magic link plus code.

Operator registration per environment:

- Use a reviewed database change to register the client and exact callback. The
  app must retain that callback in `allowed_origins`. Keep the default 30-day
  credential lifetime while its key remains readable by the app renderer.
- Store the Android package and release signing fingerprints on that same
  registration. The API and Pages proxy serve the resulting Digital Asset Links.
  Verify `adb shell pm get-app-links <application-package>` reports the host as
  `verified` before qualifying device sign-in.
- The Steward tenant must list its browser callback in `allowedRedirectUrls`.
  An explicit `tenant_id` means `STEWARD_OAUTH_ALLOWED_REDIRECTS` does not apply.
  Steward deploys separately from the Cloud API.
- Optional browser sign-in configuration belongs to the same database record.
  It retains the exact initiating loopback return, storage key, API origin and
  tenant. Separate clients must use distinct browser paths and storage keys.

For a Cloud-hosted callback, Pages resolves the matching database registration
through its API service binding. Unknown routes keep ordinary site behavior.
When Android does not intercept a registered callback, the no-store fallback
never forwards a code: package-name intents do not verify the signer. The
control opens the app with no parameters, or only `error=app_link_unverified`
and a well-formed state. The page clears query and fragment from history.
Success still requires a verified App Link. Validate public metadata, callback
hosts and real device link delivery before declaring live sign-in accepted.

Remaining Cloud-hosted pages a native sign-in can still reach: this fallback
page, and Steward's OAuth error page inside the Custom Tab for non-MFA failures
(its "Return and try again" link is a contract error return).

## Subscription grant codes and entitlements

Grant codes are Cloud-native, not Stripe promotion codes. A redeemed code gives
the organization its plan (default Plus for 183 days) through the existing
entitlement and monthly allowance tables, then reverts. One grant per
organization per code family. An effective paid subscription keeps precedence:
a grant redeemed during a paid plan runs at the same time and serves only after
the paid plan stops serving (lapse, cancellation or expiry) inside the grant
window. The redeem response says so with `grant.paidPlanTakesPrecedence`.

A code can instead carry a calendar-month term (`duration_months`, for example
a six-month pilot): the window ends on the same UTC date and time that many
months after redemption, clamped to a shorter month's last day. A code marked
`requires_no_paid_plan` is refused with 409
`subscription_grant_paid_plan_active` while the organization has an open
(pending, incomplete, active, grace, past due or unpaid) organization
subscription, or when its subscription authority is unknown, so an existing
payer is never billed for a window the grant also covers. Redemption never
creates a payment method, invoice or renewal.

`GET /api/v1/billing/limits` reports the active grant in the additive v2
`grant` observation: `grantId`, `planKey`, `startsAt`, `endsAt` (the
free-through instant, null for lifetime), `paidPlanTakesPrecedence` and the
current month's `allowance` (`granted`, `unreserved`, USD). It is
`not_applicable` (`no_active_subscription_grant`) after expiry or revocation.
Clouds without this field are unknown, not "no grant".

An administrator can mint a lifetime code with `--lifetime`. Its grant has
`endsAt: null` and remains active until revoked. The plan's monthly allowance
still resets each month without rollover. The billing reconciliation cron keeps
the current and next two monthly periods funded; missed months do not accumulate.

- `POST /api/v1/subscription/redeem` with `{code, idempotencyKey}`, using an API
  key or a session. Replays return the original grant. Unknown, expired,
  disabled and used-up codes return one generic 400. Limited per credential
  (own counter) and per IP. Codes are 16 Crockford base32 characters; O reads
  as 0 and I/L as 1.
- `GET /api/v1/subscription/entitlement` returns `{entitlement}`, a 30-minute
  ES256 JWS (`typ` `eliza-entitlement+jwt`, `aud` `eliza-alpha-phone`). It
  never expires after the plan window or allowance period it reports. Format
  `ver: 2` adds `plan_allowance` `{unit: "usd_micros", granted, remaining,
  periodStart, resetsAt}` when the plan has a current allowance period.
  Amounts are integer millionths of a US dollar, Cloud's own allowance unit;
  `remaining` excludes amounts Cloud has reserved but not spent. Tokens without `ver` are v1. A new
  claim name keeps v1 clients working, because they reject an `allowance`
  claim whose unit is not requests or tokens.
- `GET /api/v1/subscription/entitlement-keys` (public, cached 60 s) returns the
  current, previous and next public keys. Both entitlement routes return 503
  until the `ELIZA_ENTITLEMENT_*` secrets are set; redeem needs
  `ELIZA_SUBSCRIPTION_GRANT_CODE_PEPPER`.
- Key rotation: set `ELIZA_ENTITLEMENT_NEXT_*` and wait over 60 s; then sign
  with the new key, move the old public key to `ELIZA_ENTITLEMENT_PREVIOUS_*`
  and clear `NEXT`; clear `PREVIOUS` after 30 minutes.
- Inference refusals: a subscriber whose current allowance is spent gets 402
  `insufficient_quota` with `code: "allowance_exhausted"` and `resetsAt`
  (402, not 429, keeps existing OpenAI-style clients). 429 bodies add
  `retryAfterSeconds`.
- Plan request buckets: completions pass a burst and a sustained token bucket
  per organization, user and plan before the policy transaction. The check is
  in memory (per Worker isolate) and adds no round trip; the Durable Object
  per-minute window stays the global limit. A refusal is 429 with
  `Retry-After` and `error.code: "rate_limited"`, `retryAfterSeconds`,
  `retryAfterMs`, `retryAt`, `plan.id` and `limit`. A cache miss, an ended
  plan window or a billing outage decides from memory with the `default`
  limits. Maps has its own buckets, with a plan's optional `maps` limits or
  else the plan's limits. The buckets are per isolate, so they bound bursts
  but are not an exact global cap: a caller spread over N isolates can get N
  full buckets. There is no shared bucket store, because KV cannot count
  atomically and a Durable Object or Redis bucket adds a round trip to every
  turn (see `plan-request-limiter.ts`).
  Set `ELIZA_CLOUD_PLAN_RATE_LIMITS` (see `shared/.env.example`); it is
  off while unset. The numbers are not selected yet; `placeholder` enables
  unselected test values only. Latency benchmark:
  `bun --conditions=eliza-source packages/cloud/scripts/plan-request-limit-latency.ts`.
  Against a deployment, `bun packages/cloud/scripts/plan-admission-deployed-latency.ts
  --config <file.json> --confirm-real-requests` reports client and Server-Timing
  p50/p95 on the existing completion and geocode routes for accounts a person
  prepares (normal, cache-miss, exhausted, expired, billing outage), minus an
  unauthenticated baseline. The config names each key's environment variable;
  normal-condition requests are real and billed or counted.

Scripts (same `DATABASE_URL` and pepper as the target environment; apply
migrations through `0547_subscription_grant_calendar_terms` first):

- Mint: `bun --conditions=eliza-source packages/cloud/scripts/admin/mint-subscription-grant-codes.ts --count N`.
  Codes print once; only HMACs are stored.
  Add `--lifetime` for no expiry, `--duration-days N` or `--duration-months N`
  (UTC calendar months) for a bounded grant, and `--requires-no-paid-plan` to
  refuse paying organizations. The staging mint workflow still passes days only.
- Revoke: `bun --conditions=eliza-source packages/cloud/scripts/admin/revoke-subscription-grants.ts --reason "..." --code XXXX-XXXX-XXXX-XXXX`
  (or `--grant-id`). Service stops at once; `--code` also disables the code.
- Staging: mint with the `Cloud staging mint grant codes` workflow, which seals
  the codes to your public key (see `packages/cloud/scripts/README.md`).

Grant rows are retained billing records. Deleting the redeeming user clears
`user_id`; an organization keeps its grant rows like its paid allowance history.

## Pending plan-change discovery

`GET /api/v1/subscriptions/plan-change/commands?limit=...` rediscovers the current
billing manager's own pending upgrade/downgrade commands. Use its opaque cursor
for the next bounded page; it is bound to organization, actor and command family.
Each page is a fresh primary read, not a frozen multi-request snapshot. Discovery
does not claim a lease, contact the payment provider or resume an operation.
The response includes original target, lease state and current-source relationship;
read the corresponding command status or refresh the subscription before acting.
Cancellation/resumption retain the separate `/subscriptions/commands` contract.

## Organization renewal review

`GET /api/v1/subscriptions/cancel/undo/review` accepts `subscriptionId` and a
positive decimal `expectedSubscriptionRevision`. It requires the current billing
manager session and returns a no-store, 60-second renewal estimate for an eligible
scheduled cancellation. The pinned provider invoice preview includes tax, discounts
and customer balance; unsupported or incomplete previews fail closed. It creates
no command, invoice or payment. `termsDigest` compares reviewed terms; it is not an
authorization token or price lock. Use the confirmation route below to persist and revalidate reviewed terms
before a reversal dispatch.

`POST /api/v1/subscriptions/cancel/undo/confirm` requires the subscription ID,
expected lifecycle revision, idempotency key and `expectedRenewalTermsDigest`
from the review. It persists fresh matching terms with the durable command and
revalidates them before dispatch. Reusing the same intent reads its recorded
outcome; it never dispatches again. Changed terms before admission return 409;
a rejection with a still-ready lease becomes FAILED, while a started dispatch
retains OUTCOME_UNKNOWN until observation resolves it. Recovery fails expired
prepared reviews without reconstructing a mutation. The existing undo/status
APIs remain compatible; consumers needing reviewed confirmation use this route.
Apply migration `0510_subscription_renewal_review_receipts` before deploying.

## Organization upgrade review

`POST /api/v1/subscriptions/upgrade/review` accepts `subscriptionId`, a positive
safe-integer `expectedSubscriptionRevision`, and a catalog `targetPlanKey`.
The current billing manager session is required and revalidated after provider
reads. The no-store response contains `quoteId` and `review`, separating due-now
proration/tax/discount/customer-balance terms from a long-term recurring estimate.
The exact reviewed timestamp and prorated additional allowance are retained.
Apply organization-upgrade migrations 0511 through 0520 before deployment.
Saving a quote creates no charge, command or allowance grant. Confirmation and
payment continuation use the separate endpoints below; scheduled downgrade remains
separate lifecycle work.

`POST /api/v1/subscriptions/upgrade/confirm` accepts only `quoteId` and
`idempotencyKey`. It revalidates the current manager and original review before
one dispatch; retries retain the original command. `GET /api/v1/subscriptions/upgrade/:commandId`
reads durable status without provider work. Both return no-store responses and
require a current billing-manager session. `OUTCOME_UNKNOWN` can include pending
payment and must not trigger a new intent. `failure: review_required` means an
unstarted review ended; `invoice_void` requires definitive original void evidence.
Product UI/native adoption and real provider acceptance remain separate work.

`POST /api/v1/subscriptions/upgrade/:commandId/payment` reconciles the original
command and returns either durable status or an ephemeral private hosted-invoice
continuation. It checks the original invoice, reviewed amount, pending target and
unpaid payment intent, then revalidates manager/source/session authority. It never
creates or pays an invoice. The no-store URL must stay out of logs, model context
and history. Call again after browser return; return alone does not prove payment.

`POST /api/v1/subscriptions/downgrade/review` uses the same authenticated catalog
intent and returns an immutable lower-plan quote. `effectiveAt` is the current
period end and `amountDueNowCents` is zero. `recurringEstimate` is a long-term
estimate, not a guaranteed next invoice. This endpoint creates no provider
schedule, command, charge or allowance change; downgrade confirmation is not
yet exposed. Upgrade confirmation rejects a downgrade quote.

Organization downgrade confirmation uses `POST /api/v1/subscriptions/downgrade/confirm`
with only `quoteId` and `idempotencyKey` from an explicitly reviewed original quote.
`GET /api/v1/subscriptions/downgrade/{commandId}` reads durable status without
provider work. Both require the current billing-manager session, recheck identity
before returning, and return no-store responses. Confirmation resumes the original
journal; it never repeats a started provider effect. APPLIED records a pending
lower plan, not payment or immediate lower-plan allowance. Missing/changed original
command authority is a conflict, not proof that a replacement intent is safe.
Apply scheduling migrations through 0527 before deployment. Unattended recovery,
configured-schedule undo/cancel/resume, retained-adjustment payment authority and
live qualification remain required before product rollout.

## Speech rendering controls

`POST /api/v1/voice/tts` accepts optional `speed` (0.7–1.2), `previousText` and
`nextText` (at most 5,000 characters each), and `applyTextNormalization`
(`auto`, `on`, `off`) for ElevenLabs synthesis. Explicitly pin an ElevenLabs
voice when the deployment defaults to another provider; unsupported providers
reject these options instead of silently dropping them. Context passes through
content screening, but only the synthesized text is priced. Requests with any
rendering control bypass the legacy audio cache. Explicit normalization takes
precedence over the service's legacy latency optimization. Successful responses
with explicit speed include `X-Eliza-TTS-Speed`, allowing clients to avoid applying
pace twice and detect older deployments. Response audio and
existing authorization, admission and billing boundaries are unchanged.

Set `withTimestamps: true` with an ElevenLabs voice to receive
`application/x-ndjson` and `X-Eliza-TTS-Timing: character-v1`. Timed output is MP3
only and bypasses audio caching. Each `audio` record has a zero-based sequence,
base64 audio, MIME type, original alignment and normalized alignment (nullable).
Alignment arrays retain provider character coordinates; no timing is estimated.
A final `done` record reports frame/audio-byte totals; missing completion means
the stream is incomplete. Consumers must validate timing and bind it to their
playback clock. The adapter bounds audio to 8 MiB, combined alignment to 50,000
characters and records to 2,048; exceeding a limit fails rather than truncates.
Cancellation aborts the provider transport. Provider errors after response headers
error the stream without a completion record; existing synthesis billing semantics
remain unchanged. This endpoint alone does not provide client streaming playback.

## Maps

`/api/v1/maps/*` is the shared Maps data service for agents. `GET capabilities`
returns the provider, dataset revision, regions, travel modes and attribution.
`POST geocode`, `reverse`, `places/search`, `places/details` and `routes` take
the query or coordinates in the JSON body, so location data is not in URLs or
logs. Each route needs an API key or session and either an active or trialing
plan or sufficient purchased credits (`402 insufficient_credits`). Plans include
Maps through their Maps allowance. Without a plan, Google requests reserve the
published global API unit cost with no platform markup and settle the observed
provider calls. Account-wide Google discounts and free caps require later invoice
reconciliation. Metadata does not incur a charge. Duplicate request IDs do not
start another provider call. An unknown provider outcome conservatively settles
the admitted estimate through the existing billing owner. A failed settlement
retains that first choice for retry; no automatic later refund is promised. The
`admit` hook in `src/lib/maps-route.ts` applies the Maps request buckets while
`ELIZA_CLOUD_PLAN_RATE_LIMITS` is set: `429 rate_limited` with `Retry-After`
and `retryAfterSeconds` in the body. The buckets run after the plan read, so a
refused Maps request still costs that database read.
Success bodies name the provider and carry its attribution. Failures are typed:
`422 unsupported_region | unsupported_mode | no_route`, `503 maps_not_configured
| provider_unavailable` (with `Retry-After`), `502 provider_invalid_response`.
Cloud never returns guessed places or routes. Navigation and GPS stay on the device.

The provider is chosen by settings (`shared/src/lib/services/maps/provider-registry.ts`).
The default, `ELIZA_MAPS_PROVIDER=osm`, is OpenStreetMap data on an operator
Nominatim-compatible geocoder (search, geocode, reverse, details) and a
GraphHopper router (routes, profiles `car`, `foot`, `bike`); set
`ELIZA_MAPS_ROUTER=valhalla` for a Valhalla router. Ops must provision, for
each environment:

- `ELIZA_MAPS_GEOCODER_URL`: HTTPS Nominatim 4.3 or later loaded with the region
  extracts; optional `ELIZA_MAPS_GEOCODER_API_KEY`.
- `ELIZA_MAPS_ROUTER_URL`: HTTPS GraphHopper (or Valhalla) with the same extracts;
  optional `ELIZA_MAPS_ROUTER_API_KEY` and `ELIZA_MAPS_ROUTER_PROFILES`
  (`{"drive":"car","walk":"foot","bicycle":"bike"}` by default).
  Set `ELIZA_MAPS_ROUTE_ALTERNATIVES=false` if the deployment cannot compute
  alternative routes.
- `ELIZA_MAPS_COVERAGE_JSON`: the regions both services cover, as
  `[{"id","name","bounds":[west,south,east,north]}]`.
- `ELIZA_MAPS_DATASET_REVISION`: the extract date or version that is served.
- Optional `ELIZA_MAPS_OPERATOR`, `ELIZA_MAPS_ATTRIBUTION` and
  `ELIZA_MAPS_PROVIDER_ID`.

`ELIZA_MAPS_PROVIDER=google` serves the same contract from Google Maps
Platform instead: Places API (New) text search and place details, Geocoding API
geocode and reverse, Routes API `computeRoutes` (drive with live traffic, walk,
bicycle, and transit on published timetables) and Map Tiles API 2D roadmap
tiles. Ops provision:

- Secret `GOOGLE_MAPS_API_KEY`: a server key restricted to those four APIs
  (no application restriction usable from Workers; restrict by API). It goes
  only in request headers or Google's own request URLs and never leaves Cloud.
- Optional `ELIZA_MAPS_COVERAGE_JSON` (default: one `world` region),
  `ELIZA_MAPS_LANGUAGE` (BCP-47, e.g. `en-US`), `ELIZA_MAPS_REGION` (CLDR,
  e.g. `US`; tiles default to `en-US`/`US`), `ELIZA_MAPS_ROUTE_ALTERNATIVES`,
  `ELIZA_MAPS_DATASET_REVISION` (default `google-maps-platform-live`),
  `ELIZA_MAPS_PROVIDER_ID` (default `eliza-cloud-google`) and
  `ELIZA_MAPS_ATTRIBUTION` (default `Google Maps`).
- `ELIZA_MAPS_TILES=false` turns the tile proxy off; `ELIZA_MAPS_TRAFFIC=none`
  drops live traffic (traffic-aware routes bill as Routes Pro);
  `ELIZA_MAPS_TRANSIT=false` drops transit.

`capabilities.traffic` is `live` and `capabilities.transit` is `scheduled`
while those are on; `modes` then includes `transit`. Drive routes are requested
`TRAFFIC_AWARE`, carry `traffic: "live"` and `staticDurationSeconds` (the
free-flow time); walk, bicycle and transit routes carry `traffic: "none"`.
Transit ride steps carry `transit` (`line`, `vehicle`, `headsign`, stops,
times, `stopCount`, `color`). `POST routes` accepts an optional `departAt`
(ISO 8601) for timetables and traffic prediction; a past departure for a
traffic-aware drive is `400 invalid_request`. Search asks only for basic place
fields (Text Search Pro); details adds website, phone and opening hours.

`GET /api/v1/maps/tiles/{z}/{x}/{y}` returns one PNG roadmap tile
(`Cache-Control: no-store`) when the provider serves tiles;
`capabilities.tiles` then gives the URL template, zoom range, tile size and
the attribution a host must show on the map, and `capabilities.map` is `true`.
`POST /api/v1/maps/tiles/viewport` with `{zoom, north, south, east, west}`
returns `{providerId, copyright, maxZoom}`: the copyright for the visible area,
which the host shows with the tiles (it is metadata like `capabilities`: it
needs Maps access but no `Idempotency-Key` and consumes no allowance).
plugin-maps' `createCloudMaps(..., { tileRequest })` and `MapPlane` with a
`cloud-raster` basemap draw these tiles. Cloud creates the Map Tiles
session once per isolate, key, language and region, renews it an hour before
it expires and once more if Google refuses it. Tiles use the same
authentication, funding and durable admission as every Maps operation:
one request unit (included-plan allowance or Google unit cost from credits) and a
unique `Idempotency-Key` per tile, so size the
`ELIZA_CLOUD_MAPS_REQUEST_ALLOWANCES` plans for map browsing (a screen is
roughly 12-20 tiles). Other providers answer `503 maps_not_configured`.

`capabilities` also reports `sources` and a location `disclosure`: the services
that receive a request's text and coordinates and their operator. Cloud records
only the operation and result code. A self-hostable reference stack with TLS,
an access key and request logging disabled is in `infra/cloud/maps`.

Ops also own the update schedule (dataset freshness), monitoring, capacity and
ODbL obligations. Transit, traffic and map tiles are not served.

Active plans use a separate organization Maps request allowance without a
credit charge (Alpha P-56, issue #410). Accounts without a plan reserve provider
costs from purchased credits instead. Operators must set
`ELIZA_CLOUD_MAPS_REQUEST_ALLOWANCES` to a selected JSON policy with
`{selected:true,plans:{<planKey>:{requests:<integer>,windowSeconds:<integer>}}}`.
No numeric defaults are provided. Zero requests is a valid closed allowance.
Windows start at UTC epoch multiples of the selected duration. Policy changes
retain use in the current window; a changed duration refuses until that window
ends. Selected `ELIZA_CLOUD_PLAN_RATE_LIMITS` with usable burst and sustained limits
is also required; its explicit default plan fallback is preserved. Both dimensions are enforced in
shared durable storage and carry across allowance window resets.

POST Maps requests require `Idempotency-Key`. Included-plan admission consumes one request;
repeating the same credential/request ID never grants another provider call.
Cancellation before admission consumes nothing. Accepted requests, lost
acknowledgements, and cancellation after admission stay consumed. Outcome
updates are idempotent. Credit settlement retains billable provider work,
including no-result responses, and releases known nonbillable failures. Provider
timeouts and lost outcome updates remain unknown. Durable replay records retain only credential
identity, operation, admission time/window and outcome, with no query,
coordinates, payload hash or provider response. These records are not expired
because expiry would permit replay; account-erasure policy must cover them.
Storage grows by one small metadata record per admitted request. Operators must
monitor Durable Object storage; full/unavailable storage refuses admission. A
future compaction policy must preserve replay refusal, not silently expire IDs.

Strong credential revocation and the organization DO binding are required.
The route holds the primary policy read lock through admission. Identity cache
reuse does not establish cache-only entitlement admission: ordinary policy
writers do not synchronously fence every cached generation. Shared allowance
correctness is implemented; deployed latency/audio and numeric policy selection
remain separate acceptance work. Coverage metadata does not consume allowance.

## Hosted speech migration

With the Workers AI binding configured, supported legacy Kokoro voice IDs select
replacement Aura-2 voices from `KOKORO_CLOUDFLARE_VOICES`. These are replacement
voices, not the original Kokoro identities. Responses identify the actual provider
and speaker in `X-Eliza-TTS-Provider` and `X-Eliza-TTS-Voice`. Configured Cartesia
defaults and custom ElevenLabs voices retain their existing selection and billing.
Set `VOICE_BATCH_STT_PROVIDER=cloudflare` to move a pinned Whisper deployment to
Workers AI Nova-3, including word timestamps and Telegram Ogg voice notes; verify authenticated TTS/STT before retiring the old services.

Workers AI TTS accepts up to 2,000 characters per request. Longer text is rejected explicitly before synthesis; it is never truncated.

## Public service identity and legal documents

`GET /api/public/service` supplies plain-text documents for app-owned sign-in
views. Set the public Worker binding `CLOUD_PUBLIC_SERVICE_JSON` to an object
with `name`, `terms`, and `privacy`. Each document has `title`, `revision`, and
`sections`; each section has `title` and a nonempty `paragraphs` string array.
Provide the service operator's approved text. The endpoint does not fetch URLs,
accept caller-defined branding, infer consent, or require a login session.
Missing, malformed, or over-256-KiB configuration returns HTTP 503. Responses use
`Cache-Control: no-store`; consumers must render strings as text, never HTML.
No product identity or default legal agreement is inserted by this endpoint.
The Cloudflare release workflow reads the same-named protected environment
variable through its atomic Worker-binding pipeline. A blank source preserves
the deployed value. This uses the existing binding mechanism even though the
content is public. To withdraw published documents, replace the binding with
`{}` so the endpoint refuses it; an empty source is not a deletion request.

App deletion is asynchronous. `DELETE /api/v1/apps/:id` returns `202` with the
original `jobId` while teardown is pending, and `200` only for confirmed completion.
Poll the existing jobs endpoint and require its matching app-deletion receipt before
removing the app from local state. Cancelling a client wait does not cancel teardown.
The original deletion fence remains in place after a failed or uncertain provider
operation; retries read the same job and cannot change its repository-deletion option.
A missing GitHub deletion acknowledgement reports `operator_reconciliation_required`.
It does not repeat the DELETE or accept a 404 as success. Escalate the original job
and repository ID to an operator; this release has no automatic evidence-import
endpoint. Independent original provider evidence is required before an operator
can reconcile that receipt. The app and its deletion fence remain retained.
