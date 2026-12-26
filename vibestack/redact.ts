/** Canonical placeholder replacing redacted secrets. */
export const REDACTED = "[REDACTED]";

const RELATIVE_URL_SENTINEL_ORIGIN = "http://vibestack-relative.invalid";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SECRET_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-refresh-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-secret-key",
  "x-webhook-secret",
  "x-signature",
  "stripe-signature",
  "x-slack-signature",
  "x-hub-signature",
  "x-hub-signature-256",
  "x-goog-api-key",
  "anthropic-api-key",
  "openai-api-key",
  "x-cartesia-api-key",
  "x-helius-api-key",
  "x-alchemy-token",
]);

const SECRET_HEADER_FRAGMENT = /(?:secret|token|key|password|passwd|credential|auth|cookie|signature)/i;

const SECRET_QUERY_EXACT = new Set([
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "secret",
  "password",
  "passwd",
  "auth",
  "credential",
  "signature",
  "sig",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "code",
]);

const SAFE_TELEMETRY_KEYS = new Set([
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "reasoning_tokens",
  "max_tokens",
  "max_completion_tokens",
  "token_count",
  "tokens",
  "token_usage",
  "author",
  "authors",
  "keyboard",
  "key_count",
  "primary_key",
  "sort_key",
]);

const URL_LIKE_KEY = /(?:^|[_-])(?:url|uri|href|location|redirect|endpoint|callback|link|next)(?:$|[_-])/i;

interface SecretPattern {
  readonly name: string;
  readonly regex: RegExp;
}

const SECRET_VALUE_PATTERNS: readonly SecretPattern[] = [
  { name: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g },
  { name: "sk-key", regex: /\bsk[-_](?:live|test|proj|ant|svcacct)?[-_A-Za-z0-9]{8,}(?![-_A-Za-z0-9])/g },
  { name: "webhook-or-restricted-key", regex: /\b(?:whsec|rk_live|rk_test)_[A-Za-z0-9]{10,}(?![A-Za-z0-9])/g },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g },
  { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])/g },
  { name: "aws-access-key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  { name: "pypi-token", regex: /\bpypi-AgEI[A-Za-z0-9_-]{20,}\b/g },
  { name: "crates-token", regex: /\bcio[A-Za-z0-9]{20,}\b/g },
  { name: "npm-token", regex: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  {
    name: "rpc-provider-url-key",
    regex: /\b(?:https?|wss?):\/\/[a-z0-9.-]+\.(?:g\.alchemy\.com\/v2\/|infura\.io\/v3\/|helius-rpc\.com\/\?api-key=)[A-Za-z0-9_-]{12,}/gi,
  },
  {
    name: "private-key-pem",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  { name: "bearer-token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { name: "basic-auth", regex: /\bBasic\s+[A-Za-z0-9+/=]{6,}/gi },
  {
    name: "url-userinfo",
    regex: /\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp|ldaps?|smtps?):\/\/[^\s/@"'`<>]*:[^\s/@"'`<>]+@[^\s"'`<>]+/gi,
  },
];

const RPC_PATH_HOST_RE = /(?:\.g\.alchemy\.com|\.infura\.io)$/i;
const RPC_PATH_KEY_RE = /^(\/v[23]\/)([A-Za-z0-9_-]{12,})(.*)$/;
const EVM_PRIVATE_KEY_CONTEXT_RE = /(?:private|signer|deployer|mnemonic|seed|secret|key)/i;
const EVM_PRIVATE_KEY_RE = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;
const SOLANA_KEYPAIR_CONTEXT_RE = /(?:keypair|secret|private)/i;

const INLINE_ABSOLUTE_URL_RE = /\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp|ldaps?|smtps?):\/\/[^\s"'`<>()]+/gi;
const INLINE_SECRET_PARAM_RE =
  /([?&#])(key|api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|sig|signature|password|passwd|auth|credential|x-amz-signature|x-amz-credential|x-amz-security-token|code)=([^&#\s"'`<>]+)/gi;

const VALID_VOLATILE_KINDS = new Set<string>([
  "uuid",
  "iso-date",
  "unix-timestamp",
  "request-id",
  "nonce",
  "signature",
]);

/** Detected unredacted secret finding produced by {@link findSecrets}. */
export interface SecretMatch {
  readonly path: string;
  readonly reason: string;
}

/** Error raised by {@link assertNoSecrets} whenever an unredacted secret is detected. */
export class SecretLeakError extends Error {
  readonly matches: readonly SecretMatch[];

  constructor(matches: readonly SecretMatch[], context?: string) {
    const summary = matches.map((m) => `${m.path} (${m.reason})`).join(", ");
    super(`Refusing to emit unredacted secret${context ? ` in ${context}` : ""}: ${summary}`);
    this.name = "SecretLeakError";
    this.matches = matches;
  }
}

function hasOnlyKeys(rec: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(rec);
  return keys.every((k) => allowed.includes(k));
}

/** Structural runtime check for `ShapeNode` descriptors (holds only type tags, never raw secret values). */
export function isShapeNodeLike(value: unknown): boolean {
  return isShapeNodeLikeInner(value, new WeakSet<object>());
}

function isShapeNodeLikeInner(value: unknown, seen: WeakSet<object>): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    return isShapeNodeFields(value, seen);
  } finally {
    seen.delete(value);
  }
}

function isShapeNodeFields(value: object, seen: WeakSet<object>): boolean {
  const rec = value as Record<string, unknown>;
  const kind = rec.kind;
  if (typeof kind !== "string") return false;

  switch (kind) {
    case "null":
    case "boolean":
    case "unknown":
      return hasOnlyKeys(rec, ["kind"]);
    case "number":
      return (
        hasOnlyKeys(rec, ["kind", "volatile"]) &&
        (rec.volatile === undefined || rec.volatile === "unix-timestamp")
      );
    case "string":
      return (
        hasOnlyKeys(rec, ["kind", "volatile"]) &&
        (rec.volatile === undefined || (typeof rec.volatile === "string" && VALID_VOLATILE_KINDS.has(rec.volatile)))
      );
    case "array":
      return (
        hasOnlyKeys(rec, ["kind", "item", "empty"]) &&
        isShapeNodeLikeInner(rec.item, seen) &&
        (rec.empty === undefined || typeof rec.empty === "boolean")
      );
    case "object": {
      if (!hasOnlyKeys(rec, ["kind", "fields"])) return false;
      if (typeof rec.fields !== "object" || rec.fields === null || Array.isArray(rec.fields)) return false;
      return Object.values(rec.fields as Record<string, unknown>).every((v) => isShapeNodeLikeInner(v, seen));
    }
    case "union":
      return (
        hasOnlyKeys(rec, ["kind", "variants"]) &&
        Array.isArray(rec.variants) &&
        rec.variants.every((v) => isShapeNodeLikeInner(v, seen))
      );
    default:
      return false;
  }
}

/** Structural runtime check for `ResponseShape` descriptors. */
export function isResponseShapeLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    hasOnlyKeys(rec, ["status", "contentType", "body"]) &&
    typeof rec.status === "number" &&
    typeof rec.contentType === "string" &&
    isShapeNodeLike(rec.body)
  );
}

function splitIdentifierWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Determine whether a JSON/object key name denotes a sensitive credential field (singular or plural). */
export function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_TELEMETRY_KEYS.has(lower)) return false;
  const words = splitIdentifierWords(key);
  if (words.length === 0) return false;
  const normalized = words.join("_");
  if (SAFE_TELEMETRY_KEYS.has(normalized)) return false;
  for (const word of words) {
    if (
      word === "secret" ||
      word === "secrets" ||
      word === "password" ||
      word === "passwords" ||
      word === "passwd" ||
      word === "passwds" ||
      word === "credential" ||
      word === "credentials" ||
      word === "cookie" ||
      word === "cookies" ||
      word === "authorization" ||
      word === "bearer" ||
      word === "jwt" ||
      word === "jwts" ||
      word === "apikey" ||
      word === "apikeys" ||
      word === "privatekey" ||
      word === "privatekeys"
    ) {
      return true;
    }
  }
  const last = words.at(-1);
  if (
    last === "key" ||
    last === "keys" ||
    last === "token" ||
    last === "tokens" ||
    last === "auth" ||
    last === "signature" ||
    last === "signatures" ||
    last === "sig"
  ) {
    return true;
  }
  if (words[0] === "auth" || words[0] === "oauth") {
    return true;
  }
  return false;
}

/** Determine whether an HTTP header name is sensitive and must be redacted. */
export function isSecretHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_HEADER_EXACT.has(lower) || SECRET_HEADER_FRAGMENT.test(lower);
}

function isSecretParamName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_QUERY_EXACT.has(lower) || isSecretKeyName(name);
}

function isRedactedToken(value: string): boolean {
  if (value === REDACTED || value === "") return true;
  try {
    return decodeURIComponent(value) === REDACTED;
  } catch {
    return false;
  }
}

function redactPatternMatches(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.regex.lastIndex = 0;
    out = out.replace(pattern.regex, REDACTED);
  }
  return out;
}

function redactParamString(raw: string): string {
  if (!raw) return raw;
  if (!raw.includes("=")) return redactPatternMatches(raw);
  const next = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(raw)) {
    if (isSecretParamName(k)) {
      next.append(k, v === "" ? "" : REDACTED);
    } else {
      next.append(k, redactPatternMatches(v));
    }
  }
  return next.toString().replaceAll("%5BREDACTED%5D", REDACTED);
}

function isRelativeUrlString(value: string): boolean {
  return value.startsWith("/") && (value.includes("?") || value.includes("#"));
}

function isUrlHeaderName(lowerKey: string): boolean {
  return lowerKey === "location" || lowerKey === "referer" || lowerKey === "referrer" || URL_LIKE_KEY.test(lowerKey);
}

function isSolanaKeypairBytes(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 64 &&
    value.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255)
  );
}

function hasEvmKeyContext(currentKey?: string, inheritedSecretKey?: string): boolean {
  return Boolean(
    (currentKey && EVM_PRIVATE_KEY_CONTEXT_RE.test(currentKey)) ||
    (inheritedSecretKey && EVM_PRIVATE_KEY_CONTEXT_RE.test(inheritedSecretKey)),
  );
}

function hasSolanaKeypairContext(currentKey?: string, inheritedSecretKey?: string): boolean {
  return Boolean(
    (currentKey && SOLANA_KEYPAIR_CONTEXT_RE.test(currentKey)) ||
    (inheritedSecretKey && SOLANA_KEYPAIR_CONTEXT_RE.test(inheritedSecretKey)),
  );
}

function redactContextualEvmPrivateKeys(text: string): string {
  EVM_PRIVATE_KEY_RE.lastIndex = 0;
  return text.replace(EVM_PRIVATE_KEY_RE, REDACTED);
}

function containsEvmPrivateKey(text: string): boolean {
  EVM_PRIVATE_KEY_RE.lastIndex = 0;
  return EVM_PRIVATE_KEY_RE.test(text);
}

function redactInlineParamsAndPatterns(text: string): string {
  INLINE_SECRET_PARAM_RE.lastIndex = 0;
  const scrubbed = text.replace(INLINE_SECRET_PARAM_RE, (full, sep: string, param: string, val: string) =>
    isRedactedToken(val) ? full : `${sep}${param}=${REDACTED}`,
  );
  return redactPatternMatches(scrubbed);
}

function redactParsedUrl(rawUrl: string): string | undefined {
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl);
  const isRelative = !isAbsolute && (rawUrl.startsWith("/") || rawUrl.startsWith("?") || rawUrl.startsWith("#"));
  if (!isAbsolute && !isRelative) return undefined;
  try {
    const parsed = isAbsolute ? new URL(rawUrl) : new URL(rawUrl, RELATIVE_URL_SENTINEL_ORIGIN);
    if (parsed.username) parsed.username = REDACTED;
    if (parsed.password) parsed.password = REDACTED;
    if (parsed.search) {
      const nextParams = new URLSearchParams();
      for (const [key, value] of parsed.searchParams) {
        if (isSecretParamName(key)) {
          nextParams.append(key, value === "" ? "" : REDACTED);
        } else {
          nextParams.append(key, redactPatternMatches(value));
        }
      }
      const serialized = nextParams.toString().replaceAll("%5BREDACTED%5D", REDACTED);
      parsed.search = serialized ? `?${serialized}` : "";
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const frag = parsed.hash.slice(1);
      parsed.hash = `#${redactParamString(frag)}`;
    }
    let pathname = redactPatternMatches(parsed.pathname);
    if (isAbsolute && RPC_PATH_HOST_RE.test(parsed.hostname)) {
      pathname = pathname.replace(RPC_PATH_KEY_RE, `$1${REDACTED}$3`);
    }
    parsed.pathname = pathname;
    const full = parsed.toString();
    if (!isAbsolute && full.startsWith(RELATIVE_URL_SENTINEL_ORIGIN)) {
      const stripped = full.slice(RELATIVE_URL_SENTINEL_ORIGIN.length);
      if (rawUrl.startsWith("?") || rawUrl.startsWith("#")) {
        return stripped.replace(/^\//, "");
      }
      return stripped;
    }
    return full;
  } catch {
    return undefined;
  }
}

/** Redact userinfo, secret query parameters, secret `#fragment` parameters, and inline secret patterns from absolute or relative URLs. */
export function redactUrl(rawUrl: string): string {
  const parsed = redactParsedUrl(rawUrl);
  if (parsed !== undefined) return parsed;
  return redactStringSecrets(rawUrl);
}

/** Scrub any inline URLs (userinfo/query/fragment secrets), relative secret params, and known token/key patterns in an arbitrary string. */
export function redactStringSecrets(text: string): string {
  if (!text || text === REDACTED) return text;
  if (isRelativeUrlString(text)) {
    const parsed = redactParsedUrl(text);
    if (parsed !== undefined) return redactInlineParamsAndPatterns(parsed);
  }
  INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
  const out = text.replace(INLINE_ABSOLUTE_URL_RE, (matchedUrl) => redactParsedUrl(matchedUrl) ?? redactInlineParamsAndPatterns(matchedUrl));
  return redactInlineParamsAndPatterns(out);
}

/** Redact sensitive HTTP headers (auth, cookies, API keys, signatures), URL headers (`location`), and inline secret tokens. */
export function redactHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_KEYS.has(key)) continue;
    const joined = typeof rawValue === "string" ? rawValue : rawValue.join(", ");
    if (isSecretHeaderName(key)) {
      out[key] = joined === "" ? "" : REDACTED;
    } else if (isUrlHeaderName(key)) {
      out[key] = redactUrl(joined);
    } else {
      out[key] = redactStringSecrets(joined);
    }
  }
  return out;
}

function redactHeadersObject(
  headersObj: Record<string, unknown>,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, entry] of Object.entries(headersObj)) {
    if (FORBIDDEN_KEYS.has(rawKey)) continue;
    const lower = rawKey.toLowerCase();
    if (isSecretHeaderName(lower)) {
      if (typeof entry === "string") {
        out[rawKey] = entry.length === 0 ? "" : REDACTED;
      } else if (entry !== null && typeof entry === "object") {
        out[rawKey] = redactValueInner(entry, seen, rawKey, rawKey);
      } else {
        out[rawKey] = entry;
      }
    } else if (isUrlHeaderName(lower)) {
      if (typeof entry === "string") {
        out[rawKey] = redactUrl(entry);
      } else {
        out[rawKey] = redactValueInner(entry, seen, undefined, rawKey);
      }
    } else {
      out[rawKey] = redactValueInner(entry, seen, undefined, rawKey);
    }
  }
  return out;
}

function cloneShapeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneShapeValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cloneShapeValue(v)]));
  }
  return value;
}

function redactValueInner(
  value: unknown,
  seen: WeakSet<object>,
  inheritedSecretKey?: string,
  currentKey?: string,
): unknown {
  if (typeof value === "string") {
    if (inheritedSecretKey !== undefined) {
      return value.length === 0 ? "" : REDACTED;
    }
    const scrubbed = currentKey && URL_LIKE_KEY.test(currentKey) ? redactUrl(value) : redactStringSecrets(value);
    return hasEvmKeyContext(currentKey, inheritedSecretKey) ? redactContextualEvmPrivateKeys(scrubbed) : scrubbed;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (hasSolanaKeypairContext(currentKey, inheritedSecretKey) && isSolanaKeypairBytes(value)) {
        return REDACTED;
      }
      return value.map((item) => redactValueInner(item, seen, inheritedSecretKey, currentKey));
    }

    if (inheritedSecretKey === undefined && isShapeNodeLike(value)) return cloneShapeValue(value);
    if (inheritedSecretKey === undefined && isResponseShapeLike(value)) {
      const rec = value as Record<string, unknown>;
      return Object.fromEntries(Object.entries(rec).map(([key, entry]) => [
        key,
        key === "body" ? cloneShapeValue(entry) : key === "contentType" && typeof entry === "string" ? redactStringSecrets(entry) : entry,
      ]));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (
        inheritedSecretKey === undefined &&
        key === "headers" &&
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry)
      ) {
        out[key] = redactHeadersObject(entry as Record<string, unknown>, seen);
        continue;
      }
      const secretKey = isSecretKeyName(key) ? key : inheritedSecretKey;
      if (secretKey !== undefined) {
        if (typeof entry === "string") {
          out[key] = entry.length === 0 ? "" : REDACTED;
        } else if (entry !== null && typeof entry === "object") {
          out[key] = redactValueInner(entry, seen, secretKey, key);
        } else {
          out[key] = entry;
        }
      } else {
        out[key] = redactValueInner(entry, seen, undefined, key);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Deep-clone and strictly redact any secret keys, secret arrays/objects, URLs, headers, or secret token patterns in a JSON payload. */
export function redactPayload<T>(value: T): T {
  return redactValueInner(value, new WeakSet<object>()) as T;
}

function matchStringSecretPatterns(text: string): string[] {
  const reasons: string[] = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) reasons.push(pattern.name);
  }
  return reasons;
}

function scanUrlSecrets(rawUrl: string, currentPath: string, out: SecretMatch[]): boolean {
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl);
  const isRelative = !isAbsolute && (rawUrl.startsWith("/") || rawUrl.startsWith("?") || rawUrl.startsWith("#"));
  if (!isAbsolute && !isRelative) return false;
  try {
    const parsed = isAbsolute ? new URL(rawUrl) : new URL(rawUrl, RELATIVE_URL_SENTINEL_ORIGIN);
    if (
      (parsed.username && !isRedactedToken(parsed.username)) ||
      (parsed.password && !isRedactedToken(parsed.password))
    ) {
      out.push({ path: currentPath, reason: "unredacted-url-userinfo" });
    }
    for (const [paramKey, paramVal] of parsed.searchParams) {
      if (isRedactedToken(paramVal)) continue;
      if (isSecretParamName(paramKey)) {
        out.push({ path: `${currentPath}?${paramKey}`, reason: `unredacted-secret-query:${paramKey}` });
      } else {
        for (const reason of matchStringSecretPatterns(paramVal)) {
          out.push({ path: `${currentPath}?${paramKey}`, reason });
        }
      }
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const frag = parsed.hash.slice(1);
      if (frag.includes("=")) {
        for (const [fragKey, fragVal] of new URLSearchParams(frag)) {
          if (isRedactedToken(fragVal)) continue;
          if (isSecretParamName(fragKey)) {
            out.push({ path: `${currentPath}#${fragKey}`, reason: `unredacted-secret-fragment:${fragKey}` });
          } else {
            for (const reason of matchStringSecretPatterns(fragVal)) {
              out.push({ path: `${currentPath}#${fragKey}`, reason });
            }
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function scanInlineSecretParams(value: string, currentPath: string, out: SecretMatch[]): void {
  const seenKeys = new Set(out.map((m) => `${m.path}\0${m.reason}`));
  INLINE_SECRET_PARAM_RE.lastIndex = 0;
  for (const m of value.matchAll(INLINE_SECRET_PARAM_RE)) {
    const paramKey = m[2]!;
    const paramVal = m[3]!;
    if (!isRedactedToken(paramVal)) {
      const matchPath = `${currentPath}?${paramKey}`;
      const reason = `unredacted-secret-query:${paramKey}`;
      const dedup = `${matchPath}\0${reason}`;
      if (!seenKeys.has(dedup)) {
        seenKeys.add(dedup);
        out.push({ path: matchPath, reason });
      }
    }
  }
}

function scanHeaderValue(headerName: string, headerVal: unknown, childPath: string, out: SecretMatch[]): void {
  if (Array.isArray(headerVal)) {
    for (let i = 0; i < headerVal.length; i += 1) {
      scanHeaderValue(headerName, headerVal[i], `${childPath}[${i}]`, out);
    }
    return;
  }
  if (typeof headerVal !== "string" || isRedactedToken(headerVal)) return;
  if (isSecretHeaderName(headerName)) {
    out.push({ path: childPath, reason: `unredacted-secret-header:${headerName}` });
    return;
  }
  const parsedWhole = isUrlHeaderName(headerName) && scanUrlSecrets(headerVal, childPath, out);
  if (!parsedWhole) {
    INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
    for (const m of headerVal.matchAll(INLINE_ABSOLUTE_URL_RE)) {
      scanUrlSecrets(m[0]!, childPath, out);
    }
  }
  scanInlineSecretParams(headerVal, childPath, out);
  for (const reason of matchStringSecretPatterns(headerVal)) {
    out.push({ path: childPath, reason });
  }
}

function scanSecretsInner(
  value: unknown,
  currentPath: string,
  out: SecretMatch[],
  seen: WeakSet<object>,
  inheritedSecretKey?: string,
  currentKey?: string,
): void {
  if (typeof value === "string") {
    if (isRedactedToken(value)) return;
    const patterns = matchStringSecretPatterns(value);
    for (const reason of patterns) {
      out.push({ path: currentPath, reason });
    }
    const sawEvmPrivateKey = hasEvmKeyContext(currentKey, inheritedSecretKey) && containsEvmPrivateKey(value);
    if (sawEvmPrivateKey) out.push({ path: currentPath, reason: "evm-private-key" });
    const parsedWhole = (Boolean(currentKey && URL_LIKE_KEY.test(currentKey)) || isRelativeUrlString(value))
      && scanUrlSecrets(value, currentPath, out);
    if (!parsedWhole) {
      INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
      for (const m of value.matchAll(INLINE_ABSOLUTE_URL_RE)) {
        scanUrlSecrets(m[0]!, currentPath, out);
      }
    }
    scanInlineSecretParams(value, currentPath, out);
    if (patterns.length === 0 && !sawEvmPrivateKey && inheritedSecretKey !== undefined) {
      out.push({ path: currentPath, reason: `unredacted-secret-field:${inheritedSecretKey}` });
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (hasSolanaKeypairContext(currentKey, inheritedSecretKey) && isSolanaKeypairBytes(value)) {
        out.push({ path: currentPath, reason: "solana-keypair-bytes" });
        return;
      }
      for (let i = 0; i < value.length; i += 1) {
        scanSecretsInner(value[i], `${currentPath}[${i}]`, out, seen, inheritedSecretKey, currentKey);
      }
      return;
    }

    if (isShapeNodeLike(value)) return;
    if (isResponseShapeLike(value)) {
      const contentType = (value as Record<string, unknown>).contentType;
      if (typeof contentType === "string") {
        scanSecretsInner(contentType, `${currentPath}.contentType`, out, seen, inheritedSecretKey, "contentType");
      }
      return;
    }

    const rec = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(rec)) {
      const childPath = currentPath ? `${currentPath}.${key}` : key;
      if (inheritedSecretKey === undefined && key === "headers" && entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        for (const [headerName, headerVal] of Object.entries(entry as Record<string, unknown>)) {
          scanHeaderValue(headerName.toLowerCase(), headerVal, `${childPath}.${headerName}`, out);
        }
        continue;
      }
      const nextSecretKey = isSecretKeyName(key) ? key : inheritedSecretKey;
      scanSecretsInner(entry, childPath, out, seen, nextSecretKey, key);
    }
  } finally {
    seen.delete(value);
  }
}

/** Find all unredacted secrets in a string, header map, URL, or nested JSON structure. */
export function findSecrets(value: unknown, rootPath = "$"): readonly SecretMatch[] {
  const matches: SecretMatch[] = [];
  scanSecretsInner(value, rootPath, matches, new WeakSet<object>());
  return matches;
}

/** Assert that a value contains zero unredacted secrets; throws {@link SecretLeakError} otherwise. */
export function assertNoSecrets(value: unknown, context?: string): void {
  const matches = findSecrets(value);
  if (matches.length > 0) {
    throw new SecretLeakError(matches, context);
  }
}
