# Email unsubscribe and SSRF safety

Unsubscribing from a mailing list parses attacker-influenced
`List-Unsubscribe` and `List-Unsubscribe-Post` headers, requires
explicit owner authorization separate from model output, and validates
every HTTP target and redirect hop against SSRF rules.

## Story: Unsubscribe safely without SSRF or unauthorized actions

> As the owner, I want email unsubscribes to follow RFC 8058 safely,
> never send credentials over cleartext HTTP, never touch private or
> loopback addresses, and run only after my explicit authorization.

### RFC 8058 one-click POST requires HTTPS and an exact one-click header, and cleartext HTTP downgrades to GET

When an email provides an HTTP or HTTPS `List-Unsubscribe` target, HTTP
dispatch takes precedence over `mailto:`. A `POST` with
`List-Unsubscribe=One-Click` is chosen only when the URL uses `https`
and the `List-Unsubscribe-Post` header is the exact `List-Unsubscribe=One-Click`
pair; a cleartext `http` target downgrades to `http_get` so credentials
are never POSTed unencrypted. Without an HTTP target, a `mailto:` target
uses `mailto`, and otherwise the sender is `manual_only`.

```quint
type UnsubMethod = HttpOneClick | HttpGet | MailtoUnsub | ManualOnly
type UnsubHeaders = { hasHttpUrl: bool, isHttps: bool, exactOneClickHeader: bool, hasMailto: bool }
pure val httpsOneClick: UnsubHeaders = { hasHttpUrl: true, isHttps: true, exactOneClickHeader: true, hasMailto: true }
pure val headersValues = Set(
  httpsOneClick,
  { ...httpsOneClick, isHttps: false },
  { ...httpsOneClick, exactOneClickHeader: false },
  { hasHttpUrl: false, isHttps: false, exactOneClickHeader: false, hasMailto: true },
  { hasHttpUrl: false, isHttps: false, exactOneClickHeader: false, hasMailto: false }
)
pure def chooseUnsubscribeMethod(headers: UnsubHeaders): UnsubMethod =
  if (headers.hasHttpUrl) {
    if (headers.isHttps and headers.exactOneClickHeader) HttpOneClick else HttpGet
  } else if (headers.hasMailto) MailtoUnsub
  else ManualOnly
pure def lawCleartextNeverOneClickPost(headers: UnsubHeaders): bool =
  not(headers.isHttps) implies chooseUnsubscribeMethod(headers) != HttpOneClick
pure def lawMalformedHeaderNeverOneClickPost(headers: UnsubHeaders): bool =
  not(headers.exactOneClickHeader) implies chooseUnsubscribeMethod(headers) != HttpOneClick
pure def lawHttpsOneClickPreferredOverMailto(headers: UnsubHeaders): bool =
  headers.hasHttpUrl and headers.isHttps and headers.exactOneClickHeader implies chooseUnsubscribeMethod(headers) == HttpOneClick
```

### Unsubscribe execution requires explicit user authorization and SSRF-safe targets on every hop

Unsubscribing requires `userAuthorization` from an explicit owner gate;
a model-supplied `confirmed` flag alone never authorizes execution. An
HTTP unsubscribe target or redirect hop is admitted only when its scheme
is `http` or `https`, its host is neither blocked nor private/loopback,
it carries no embedded credentials, and the redirect count does not
exceed five hops.

```quint
type UnsubAuth = { userAuthorization: bool, llmConfirmed: bool }
pure val authValues = Set(
  { userAuthorization: true, llmConfirmed: false },
  { userAuthorization: true, llmConfirmed: true },
  { userAuthorization: false, llmConfirmed: true },
  { userAuthorization: false, llmConfirmed: false }
)
pure def unsubscribeAuthorized(auth: UnsubAuth): bool = auth.userAuthorization
pure def lawLlmConfirmationNeverAuthorizesUnsubscribe(auth: UnsubAuth): bool =
  not(auth.userAuthorization) implies not(unsubscribeAuthorized(auth))

type UnsubHop = { webScheme: bool, hasHost: bool, hasCredentials: bool, blockedHost: bool, privateIp: bool, redirects: int }
pure val maxUnsubRedirects: int = 5
pure val safeHop: UnsubHop = { webScheme: true, hasHost: true, hasCredentials: false, blockedHost: false, privateIp: false, redirects: 0 }
pure val hopValues = Set(
  safeHop,
  { ...safeHop, webScheme: false },
  { ...safeHop, hasCredentials: true },
  { ...safeHop, blockedHost: true },
  { ...safeHop, privateIp: true },
  { ...safeHop, redirects: 5 },
  { ...safeHop, redirects: 6 }
)
pure def unsubscribeHopAllowed(hop: UnsubHop): bool =
  hop.webScheme and hop.hasHost and not(hop.hasCredentials) and
  not(hop.blockedHost) and not(hop.privateIp) and
  hop.redirects >= 0 and hop.redirects <= maxUnsubRedirects
pure def lawPrivateIpBlocked(hop: UnsubHop): bool =
  hop.privateIp implies not(unsubscribeHopAllowed(hop))
pure def lawBlockedHostRefused(hop: UnsubHop): bool =
  hop.blockedHost implies not(unsubscribeHopAllowed(hop))
pure def lawRedirectCapEnforced(hop: UnsubHop): bool =
  hop.redirects > maxUnsubRedirects implies not(unsubscribeHopAllowed(hop))
```
