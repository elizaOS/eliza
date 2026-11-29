/**
 * Site-agnostic Observe -> Plan -> Gate -> Act/Guide -> Verify -> HITL-Commit
 * browser walkthrough engine for arbitrary web tasks. Zero site-specific rules,
 * zero hardcoded model IDs, zero external dependencies beyond page-command.mjs.
 */
import {
  classifyActionConsequence,
  dismissBlockerCommand,
  pageCommand,
} from "./page-command.mjs";
import { walkthroughGuidanceHud } from "./page-guidance.mjs";

export const WALKTHROUGH_PHASES = Object.freeze([
  "idle",
  "observing",
  "planning",
  "acting",
  "verifying",
  "paused_handoff",
  "completed",
  "blocked",
  "failed",
]);

export const HANDOFF_KINDS = Object.freeze([
  "NeedsPrivateSignIn",
  "NeedsMFA",
  "NeedsCaptcha",
  "NeedsFileUpload",
  "NeedsCommitApproval",
  "NeedsUserDisambiguation",
  "NeedsUntrustedOriginApproval",
]);

export const CONSEQUENCE_CLASSES = Object.freeze([
  "observe",
  "navigate",
  "stage",
  "commit",
  "person_only",
]);

const TWO_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "gov.au",
  "co.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.mx",
  "co.in",
  "com.sg",
  "com.hk",
  "co.za",
  "com.cn",
  "co.kr",
  "com.tw",
  "workers.dev",
  "pages.dev",
  "github.io",
  "gitlab.io",
  "vercel.app",
  "netlify.app",
  "appspot.com",
  "herokuapp.com",
  "cloudfront.net",
  "azurewebsites.net",
  "firebaseapp.com",
  "web.app",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "amazonaws.com",
]);
const THREE_LABEL_SUFFIXES = new Set(["s3.amazonaws.com"]);

const SECRET_QUERY_KEY =
  /^(?:token|access_token|id_token|refresh_token|api_key|apikey|key|secret|password|passwd|pwd|pass|code|otp|auth|session|sid|ssn|cvv|cvc|pin)$/i;

const luhnValid = (digits) => {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
};

/**
 * Redacts credentials, tokens, SSNs, Luhn-valid payment card numbers, inline
 * secret assignments, and optional caller-supplied secret strings while
 * preserving ordinary numbers such as order IDs, amounts, dates and ZIP codes.
 */
export function redactSensitiveText(input, extraSecrets = []) {
  if (typeof input !== "string" || input.length === 0) return input ?? "";
  let out = input;
  // Bearer / API keys
  out = out.replace(
    /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{12,}|(?:sk|pk|csk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{12,})\b/gi,
    "[redacted-secret]",
  );
  // Secret URL query parameters
  out = out.replace(
    /([?&])([A-Za-z0-9_.-]+)=([^&#\s]+)/g,
    (match, sep, key) =>
      SECRET_QUERY_KEY.test(key) ? `${sep}${key}=[redacted]` : match,
  );
  // Inline key:value credential assignments (e.g. password: foo, otp=123456, cvv: 999)
  out = out.replace(
    /(?<=\b(?:password|passwd|passcode|pin|otp|cvv2?|cvc2?|secret)\s*[:=#]\s*)(?:"[^"]*"|'[^']*'|[^\s",;)}\]]+)/gi,
    "[redacted-secret]",
  );
  // Mixed-character credential token immediately following "password " / "passcode "
  // (quoted or unquoted, e.g. `password "SamplePass-99!"` or `the password SamplePass-99!`),
  // without touching plain English words like "field" or "empty".
  out = out.replace(
    /(?<=\b(?:password|passcode)\s+(?:is\s+)?)(?:"(?=[A-Za-z0-9!@#$%^&*_.-]*\d)(?=[A-Za-z0-9!@#$%^&*_.-]*[A-Za-z!@#$%^&*_-])[^"\s]{6,}"|'(?=[A-Za-z0-9!@#$%^&*_.-]*\d)(?=[A-Za-z0-9!@#$%^&*_.-]*[A-Za-z!@#$%^&*_-])[^'\s]{6,}'|(?=[A-Za-z0-9!@#$%^&*_.-]*\d)(?=[A-Za-z0-9!@#$%^&*_.-]*[A-Za-z!@#$%^&*_-])[A-Za-z0-9!@#$%^&*_.-]{6,})/gi,
    "[redacted-secret]",
  );
  // Space-separated OTP / PIN / verification code / CVV values (quoted or unquoted)
  out = out.replace(
    /(?<=\b(?:otp|pin|passcode|verification\s+code|one[- ]time\s+code|security\s+code|cvv2?|cvc2?)\s+(?:is\s+)?)(?:"(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{3,12}"|'(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{3,12}'|(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{3,12}\b)/gi,
    "[redacted-secret]",
  );
  // US SSN format NNN-NN-NNNN
  out = out.replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[redacted-ssn]");
  // CMS Medicare Beneficiary Identifier (11-char MBI format, hyphenated or compact)
  out = out.replace(
    /\b[1-9][AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d-?[AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d-?[AC-HJKMNP-RT-Y]{2}\d{2}\b/gi,
    "[redacted-gov-id]",
  );
  out = out.replace(
    /(?<=\b(?:medicare(?:\s+beneficiary)?\s+(?:id|number)|mbi)\s*(?:is\s+|[:=#]\s*))(?:[A-Z0-9]{4}-?[A-Z0-9]{3}-?[A-Z0-9]{4})\b/gi,
    "[redacted-gov-id]",
  );
  // Luhn-valid 13-19 digit payment card numbers (with optional spaces or hyphens),
  // excluding alphanumeric/hyphen-prefixed reference/confirmation IDs (e.g. CHS-20261003-831633).
  out = out.replace(
    /(?<![A-Za-z0-9-])\b(?:\d[ -]?){13,19}\b(?![A-Za-z0-9-])/g,
    (candidate) => {
      const digits = candidate.replace(/\D/g, "");
      return luhnValid(digits) ? "[redacted-card]" : candidate;
    },
  );
  if (Array.isArray(extraSecrets) && extraSecrets.length > 0) {
    const sorted = extraSecrets
      .filter((s) => typeof s === "string" && s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) out = out.split(secret).join("[redacted-secret]");
    }
  }
  return out;
}

function redactDeep(value, extraSecrets = [], seen = new WeakSet()) {
  if (typeof value === "string") return redactSensitiveText(value, extraSecrets);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, extraSecrets, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactDeep(v, extraSecrets, seen);
  }
  return out;
}

/** Strips query strings, fragments, and embedded credentials for zero-PII telemetry. */
export function stripUrlQuery(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return redactSensitiveText(rawUrl).split(/[?#]/)[0] ?? "";
  }
}

const isLoopbackHost = (host) =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]";

const registrableSiteOf = (host) => {
  const clean = (host || "").toLowerCase().replace(/\.$/, "");
  if (!clean || /^[\d.]+$/.test(clean) || clean.includes(":")) return null;
  const labels = clean.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  if (labels.length >= 3) {
    const lastThree = labels.slice(-3).join(".");
    if (THREE_LABEL_SUFFIXES.has(lastThree))
      return labels.length >= 4 ? labels.slice(-4).join(".") : null;
  }
  const lastTwo = labels.slice(-2).join(".");
  if (TWO_LABEL_SUFFIXES.has(lastTwo))
    return labels.length >= 3 ? labels.slice(-3).join(".") : null;
  return lastTwo;
};

/** Checks whether targetUrl is permitted under currentOrigin + allowedOrigins / same-site policy. */
export function isOriginAllowed(
  targetUrl,
  { currentOrigin, allowedOrigins = [], allowSameSiteSubdomains = false } = {},
) {
  try {
    const target = new URL(targetUrl);
    if (target.username || target.password) return false;
    if (!["https:", "http:"].includes(target.protocol)) return false;
    const base = currentOrigin ? new URL(currentOrigin) : null;
    if (
      target.protocol === "http:" &&
      !(base?.protocol === "http:" && isLoopbackHost(target.hostname))
    )
      return false;
    if (base && target.origin === base.origin) return true;
    if (allowedOrigins.includes(target.origin)) return true;
    if (allowSameSiteSubdomains && base && target.protocol === base.protocol) {
      const a = registrableSiteOf(target.hostname);
      const b = registrableSiteOf(base.hostname);
      if (a && a === b) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const normalizeWhitespace = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const fnv1aHash = (text) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/**
 * Pure deterministic consequence classifier extending `classifyActionConsequence`
 * with `person_only` separation for sensitive credential/PII/MFA/file fields.
 */
export function classifyElementConsequence(
  element,
  { action = "click", hasPaymentCredentialField = false, commitPattern = null } = {},
) {
  if (!element || typeof element !== "object") {
    return {
      consequenceClass: "observe",
      reasons: ["missing-element"],
      requiresGrant: false,
    };
  }
  const tag = String(element.tag ?? "").toLowerCase();
  const type = String(element.type ?? "").toLowerCase();
  const sensitive = element.sensitive ?? null;
  if (tag === "input" && type === "file") {
    return {
      consequenceClass: "person_only",
      reasons: ["file-upload"],
      requiresGrant: true,
      handoffKind: "NeedsFileUpload",
    };
  }
  if (sensitive === "password" || (tag === "input" && type === "password")) {
    return {
      consequenceClass: "person_only",
      reasons: ["password-field"],
      requiresGrant: true,
      handoffKind: "NeedsPrivateSignIn",
    };
  }
  if (sensitive === "one-time-code") {
    return {
      consequenceClass: "person_only",
      reasons: ["verification-code"],
      requiresGrant: true,
      handoffKind: "NeedsMFA",
    };
  }
  if (
    sensitive === "payment-card" ||
    sensitive === "bank-account" ||
    sensitive === "government-id"
  ) {
    return {
      consequenceClass: "person_only",
      reasons: [`sensitive-${sensitive}`],
      requiresGrant: true,
      handoffKind: "NeedsPrivateSignIn",
    };
  }
  const base = classifyActionConsequence(
    {
      action,
      tag: element.tag,
      type: element.type,
      role: element.role,
      label: element.label || element.inferredLabel || "",
      submits: element.submits === true,
      sensitive: element.sensitive ?? null,
      scrollOnly: element.scrollOnly === true,
      hasHref: typeof element.href === "string" && element.href.length > 0,
      discloses: element.expanded !== undefined,
      contentEditable: element.contentEditable === true,
    },
    { hasPaymentCredentialField, commitPattern },
  );
  if (
    action === "click" &&
    element.consequence === "commit" &&
    base.consequence !== "commit"
  ) {
    return {
      consequenceClass: "commit",
      reasons: [...base.reasons, "dom-consequence-commit"],
      requiresGrant: true,
      handoffKind: "NeedsCommitApproval",
    };
  }
  return {
    consequenceClass: base.consequence,
    reasons: base.reasons,
    requiresGrant: base.requiresGrant,
    ...(base.consequence === "commit"
      ? { handoffKind: "NeedsCommitApproval" }
      : {}),
  };
}

/**
 * Extracts site-agnostic dark-pattern signals from a snapshot, merging
 * `structuredRegions.darkPatterns` with deterministic element/blocker fallback.
 */
export function detectDarkPatterns(snapshot) {
  const flags = [];
  const seen = new Set();
  const push = (flag) => {
    const key = `${flag.kind}:${flag.ref ?? flag.dismissRef ?? ""}:${String(flag.text ?? "").slice(0, 60)}`;
    if (seen.has(key)) return;
    seen.add(key);
    flags.push({
      ...flag,
      text: redactSensitiveText(String(flag.text ?? "")),
    });
  };
  for (const item of snapshot?.structuredRegions?.darkPatterns ?? []) push(item);
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
  const OPTIN =
    /\b(?:auto[- ]?pay|automatic\s+pay(?:ment)?s?|paperless|subscribe|subscription|membership|free\s+trial|protection\s+plan|warranty|marketing|promotional|newsletter|upgrade|add[- ]?on)\b/i;
  const RECURRING =
    /\b(?:subscribe\s*(?:&|and)\s*save|auto[- ]?deliver|recurring|monthly\s+plan|subscription|auto[- ]?renew)\b/i;
  const ONETIME =
    /\b(?:one[- ]?time|single\s+purchase|standard\s+purchase|pay\s+once)\b/i;
  const UPSELL =
    /\b(?:auto[- ]?pay|automatic\s+pay|free\s+trial|upgrade|protection\s+plan|subscribe|membership|paperless|special\s+offer|save\s+with\s+membership|try\s+(?:free\s+)?(?:membership|plus|pro))\b/i;
  for (const el of elements) {
    if (!el || el.scrollOnly) continue;
    const label = normalizeWhitespace(
      [el.label, el.inferredLabel, el.nearbyText, el.group].filter(Boolean).join(" "),
    );
    const isCheckbox =
      (el.tag === "input" && el.type === "checkbox") ||
      el.role === "checkbox" ||
      el.role === "switch";
    if (isCheckbox && el.checked === true && el.edited !== true && OPTIN.test(label)) {
      push({
        kind: "pre-checked-opt-in",
        ref: el.id ?? el.selector,
        targetSelector: el.targetSelector,
        label: el.label || el.inferredLabel || el.nearbyText || null,
        text: label.slice(0, 180),
      });
    }
  }
  const radios = elements.filter(
    (el) =>
      (el.tag === "input" && el.type === "radio") || el.role === "radio",
  );
  for (const radio of radios) {
    if (radio.checked !== true || radio.edited === true) continue;
    const text = normalizeWhitespace(
      [radio.label, radio.inferredLabel, radio.nearbyText].filter(Boolean).join(" "),
    );
    if (
      RECURRING.test(text) &&
      radios.some(
        (other) =>
          other !== radio &&
          ONETIME.test(
            normalizeWhitespace(
              [other.label, other.inferredLabel, other.nearbyText]
                .filter(Boolean)
                .join(" "),
            ),
          ),
      )
    ) {
      push({
        kind: "recurring-default",
        ref: radio.id ?? radio.selector,
        targetSelector: radio.targetSelector,
        label: radio.label || radio.inferredLabel || null,
        text: text.slice(0, 180),
      });
    }
  }
  for (const blocker of snapshot?.blockers ?? []) {
    if (blocker?.kind === "modal" && UPSELL.test(String(blocker.text ?? ""))) {
      push({
        kind: "upsell-modal",
        ...(blocker.ref ? { dismissRef: blocker.ref } : {}),
        text: String(blocker.text).slice(0, 180),
      });
    }
  }
  return flags;
}

/**
 * Produces a bounded, zero-PII semantic page observation for the planner with
 * unambiguous short bracketed refs (`e0`, `e1`, ...). Never leaks credentials
 * or oversized DOM payloads (e.g. 40-161KB SPA tabs).
 */
export function sanitizeObservationForPlanner(
  snapshot,
  {
    maxTextChars = 6000,
    maxControls = 80,
    maxCards = 24,
    maxTableRows = 20,
    includeReadOnly = false,
  } = {},
) {
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
  const hasPaymentCredentialField = elements.some((el) =>
    ["payment-card", "bank-account"].includes(el?.sensitive),
  );
  const darkPatterns = detectDarkPatterns(snapshot);
  const rawIdToShortRef = new Map();
  const refToElement = new Map();
  const controls = [];
  let refCounter = 0;

  const eligible = [];
  for (let idx = 0; idx < elements.length; idx++) {
    const el = elements[idx];
    if (!el || el.scrollOnly) continue;
    const isReadOnlyDateInput =
      el.readOnly === true &&
      el.tag === "input" &&
      (el.type === "date" ||
        /\b(?:dd\/mm\/yyyy|mm\/dd\/yyyy|yyyy-mm-dd|date|calendar)\b/i.test(
          `${el.placeholder ?? ""} ${el.label ?? ""}`,
        ));
    if (
      !includeReadOnly &&
      el.readOnly === true &&
      !isReadOnlyDateInput &&
      (el.tag === "input" || el.tag === "textarea")
    )
      continue;
    eligible.push({ el, idx });
  }
  let selectedEntries = eligible;
  let truncatedControls = 0;
  if (eligible.length > maxControls) {
    const inView = eligible.filter(({ el }) => el.inViewport !== false);
    const offscreen = eligible.filter(({ el }) => el.inViewport === false);
    selectedEntries = [...inView, ...offscreen]
      .slice(0, maxControls)
      .sort((a, b) => a.idx - b.idx);
    truncatedControls = eligible.length - selectedEntries.length;
  }

  for (const { el } of selectedEntries) {
    const ref = `e${refCounter++}`;
    refToElement.set(ref, el);
    if (typeof el.id === "string") rawIdToShortRef.set(el.id, ref);
    if (typeof el.selector === "string") rawIdToShortRef.set(el.selector, ref);
    const classified = classifyElementConsequence(el, {
      action:
        el.tag === "select" ||
        el.role === "combobox" ||
        el.role === "listbox" ||
        el.role === "radiogroup"
          ? "select"
          : (el.tag === "input" &&
                ![
                  "button",
                  "submit",
                  "reset",
                  "image",
                  "checkbox",
                  "radio",
                ].includes(String(el.type ?? "").toLowerCase())) ||
              el.tag === "textarea" ||
              el.contentEditable === true ||
              el.role === "textbox" ||
              el.role === "searchbox"
            ? "fill"
            : "click",
      hasPaymentCredentialField,
    });
    const bestLabel = redactSensitiveText(
      normalizeWhitespace(
        el.label ||
          el.inferredLabel ||
          el.nearbyText ||
          el.placeholder ||
          el.title ||
          el.imageText ||
          "",
      ),
    ).slice(0, 140);
    const control = {
      ref,
      tag: el.tag,
      ...(el.role ? { role: el.role } : {}),
      ...(el.type ? { type: el.type } : {}),
      ...(el.contentEditable ? { contentEditable: true } : {}),
      label: bestLabel,
      consequence: classified.consequenceClass,
      ...(el.disabled ? { disabled: true } : {}),
      ...(el.readOnly ? { readOnly: true } : {}),
      ...(el.checked !== undefined ? { checked: el.checked } : {}),
      ...(el.selected !== undefined ? { selected: el.selected } : {}),
      ...(el.pressed !== undefined ? { pressed: el.pressed } : {}),
      ...(el.expanded !== undefined ? { expanded: el.expanded } : {}),
      ...(el.current ? { current: el.current } : {}),
      ...(el.required ? { required: true } : {}),
      ...(el.invalid ? { invalid: true } : {}),
      ...(el.hasInput !== undefined ? { hasInput: el.hasInput } : {}),
      ...(el.sensitive ? { sensitive: el.sensitive } : {}),
      ...(el.selectedLabel
        ? { selectedLabel: redactSensitiveText(el.selectedLabel) }
        : {}),
      ...(Array.isArray(el.options) && el.options.length > 0
        ? {
            options: el.options.slice(0, 25).map((opt) => ({
              label: redactSensitiveText(String(opt.label ?? "")),
              ...(opt.selected ? { selected: true } : {}),
              ...(opt.disabled ? { disabled: true } : {}),
            })),
          }
        : {}),
      ...(el.fileInput ? { fileInput: el.fileInput } : {}),
      ...(el.group ? { group: redactSensitiveText(el.group).slice(0, 80) } : {}),
      ...(el.rowText
        ? { rowText: redactSensitiveText(el.rowText).slice(0, 160) }
        : {}),
      ...(el.description
        ? { description: redactSensitiveText(el.description).slice(0, 120) }
        : {}),
      ...(el.href ? { hrefOriginPath: stripUrlQuery(el.href) } : {}),
      ...(el.inDialog ? { inDialog: true } : {}),
      ...(el.inViewport === false ? { offscreen: true } : {}),
      ...(el.inShadowRoot ? { inShadowRoot: true } : {}),
      ...(el.frame ? { frameIndex: el.frame.index } : {}),
    };
    controls.push(control);
  }

  const mapRef = (raw) =>
    typeof raw === "string" ? (rawIdToShortRef.get(raw) ?? raw) : undefined;

  const sr = snapshot?.structuredRegions;
  const headings = Array.isArray(sr?.headings)
    ? sr.headings.slice(0, 32).map((h) => ({
        level: h.level,
        text: redactSensitiveText(h.text),
        ...(h.frameIndex !== undefined ? { frameIndex: h.frameIndex } : {}),
      }))
    : [];
  const landmarks = Array.isArray(sr?.landmarks)
    ? sr.landmarks.slice(0, 20).map((lm) => ({
        role: lm.role,
        ...(lm.label ? { label: redactSensitiveText(lm.label) } : {}),
        ...(lm.heading ? { heading: redactSensitiveText(lm.heading) } : {}),
        actionRefs: (lm.actionRefs ?? []).map(mapRef).filter(Boolean).slice(0, 8),
        ...(lm.frameIndex !== undefined ? { frameIndex: lm.frameIndex } : {}),
      }))
    : [];
  const tables = Array.isArray(sr?.tables)
    ? sr.tables.slice(0, 8).map((tbl) => ({
        ...(tbl.caption ? { caption: redactSensitiveText(tbl.caption) } : {}),
        ...(tbl.heading ? { heading: redactSensitiveText(tbl.heading) } : {}),
        columns: (tbl.columns ?? []).map(redactSensitiveText),
        rows: (tbl.rows ?? []).slice(0, maxTableRows).map((row) => ({
          cells: (row.cells ?? []).map(redactSensitiveText),
          actionRefs: (row.actionRefs ?? []).map(mapRef).filter(Boolean),
        })),
        rowCount: tbl.rowCount ?? tbl.rows?.length ?? 0,
        ...(tbl.frameIndex !== undefined ? { frameIndex: tbl.frameIndex } : {}),
      }))
    : [];
  const cards = Array.isArray(sr?.cards)
    ? sr.cards.slice(0, maxCards).map((card) => ({
        ...(card.heading ? { heading: redactSensitiveText(card.heading) } : {}),
        textLines: (card.textLines ?? []).map(redactSensitiveText),
        ...(card.badges?.length ? { badges: card.badges } : {}),
        actionRefs: (card.actionRefs ?? []).map(mapRef).filter(Boolean),
        ...(card.darkPatterns?.length ? { darkPatterns: card.darkPatterns } : {}),
        ...(card.frameIndex !== undefined ? { frameIndex: card.frameIndex } : {}),
      }))
    : [];
  const fileInputs = Array.isArray(sr?.fileInputs)
    ? sr.fileInputs.map((fi) => ({
        ref: mapRef(fi.ref) ?? null,
        triggerRef: mapRef(fi.triggerRef) ?? null,
        label: redactSensitiveText(fi.label),
        accept: fi.accept ?? null,
        multiple: fi.multiple === true,
        hasFiles: fi.hasFiles === true,
        fileCount: fi.fileCount ?? 0,
      }))
    : elements
        .filter((el) => el.tag === "input" && el.type === "file")
        .map((el) => ({
          ref: mapRef(el.id ?? el.selector) ?? null,
          triggerRef: mapRef(el.id ?? el.selector) ?? null,
          label: redactSensitiveText(el.label || el.inferredLabel || "File upload"),
          accept: el.fileInput?.accept ?? null,
          multiple: el.fileInput?.multiple === true,
          hasFiles: el.fileInput?.hasFiles === true,
          fileCount: el.fileInput?.fileCount ?? 0,
        }));
  const blockers = (Array.isArray(snapshot?.blockers) ? snapshot.blockers : []).map(
    (b) => ({
      kind: b.kind,
      covers: b.covers,
      overlay: b.overlay === true,
      autoDismissible:
        b.kind === "cookie-consent"
          ? Boolean(b.rejectRef)
          : b.kind !== "captcha" && b.kind !== "paywall" && Boolean(b.ref),
      ...(b.ref ? { ref: mapRef(b.ref) } : {}),
      ...(b.rejectRef ? { rejectRef: mapRef(b.rejectRef) } : {}),
      ...(b.text ? { text: redactSensitiveText(b.text).slice(0, 180) } : {}),
    }),
  );
  const mappedDarkPatterns = darkPatterns.map((dp) => ({
    kind: dp.kind,
    ...(dp.ref ? { ref: mapRef(dp.ref) } : {}),
    ...(dp.dismissRef ? { dismissRef: mapRef(dp.dismissRef) } : {}),
    ...(dp.label ? { label: redactSensitiveText(dp.label) } : {}),
    text: redactSensitiveText(dp.text).slice(0, 180),
  }));

  const fullText = redactSensitiveText(String(snapshot?.text ?? ""));
  const truncated = fullText.length > maxTextChars;
  const textExcerpt = truncated
    ? `${fullText.slice(0, maxTextChars)}\n[truncated ${fullText.length - maxTextChars} chars]`
    : fullText;

  const urlOriginPath = stripUrlQuery(snapshot?.url ?? "");
  const title = redactSensitiveText(String(snapshot?.title ?? ""));
  const contentHash = fnv1aHash(
    JSON.stringify({
      urlOriginPath,
      title,
      textLen: fullText.length,
      textHead: fullText.slice(0, 1024),
      textTail: fullText.slice(-512),
      controls: controls.map((c) => [
        c.tag,
        c.label,
        c.checked,
        c.selected,
        c.selectedLabel,
        c.hasInput,
        c.disabled,
      ]),
      blockers: blockers.map((b) => [b.kind, b.covers]),
    }),
  );

  return {
    observation: {
      urlOriginPath,
      title,
      lang: snapshot?.lang ?? null,
      pageHeading: sr?.pageHeading ? redactSensitiveText(sr.pageHeading) : null,
      domRevision: snapshot?.domRevision ?? 0,
      contentHash,
      headings,
      landmarks,
      tables,
      cards,
      fileInputs,
      blockers,
      darkPatterns: mappedDarkPatterns,
      controls,
      ...(truncatedControls > 0 ? { truncatedControls } : {}),
      textExcerpt,
      truncated,
    },
    refToElement,
    rawIdToShortRef,
    hasPaymentCredentialField,
  };
}

const COMPACT_CONSEQUENCE = {
  observe: "obs",
  navigate: "nav",
  stage: "stage",
  commit: "COMMIT",
  person_only: "PERSON_ONLY",
};

const compactControlKind = (control) => {
  const tag = String(control?.tag ?? "").toLowerCase();
  const type = String(control?.type ?? "").toLowerCase();
  const role = String(control?.role ?? "").toLowerCase();
  if (tag === "button") return role && role !== "button" ? `btn/${role}` : "btn";
  if (tag === "a") return role && role !== "link" ? `link/${role}` : "link";
  if (tag === "input") {
    if (type === "checkbox" || type === "radio" || type === "file" || type === "date")
      return type;
    return type ? `input:${type}` : "input";
  }
  if (tag === "select" || tag === "textarea" || tag === "summary") return tag;
  if (control?.contentEditable) return "textbox[ce]";
  return role || tag || "el";
};

const compactHref = (hrefOriginPath, pageOrigin) => {
  if (typeof hrefOriginPath !== "string" || !hrefOriginPath) return "";
  if (pageOrigin && hrefOriginPath.startsWith(`${pageOrigin}/`)) {
    return hrefOriginPath.slice(pageOrigin.length);
  }
  if (pageOrigin && hrefOriginPath === pageOrigin) return "/";
  return hrefOriginPath;
};

const controlNavSignature = (c) =>
  `${c.tag ?? ""}|${c.label ?? ""}|${c.hrefOriginPath ?? ""}|${c.disabled ? 1 : 0}|${c.current ?? ""}|${c.expanded ?? ""}`;

const formatControlLine = (c, pageOrigin, tableCoveredRefs) => {
  const kind = compactControlKind(c);
  const cons = COMPACT_CONSEQUENCE[c.consequence] ?? c.consequence ?? "nav";
  const parts = [`${c.ref} ${kind}[${cons}]`];
  if (c.label) parts.push(`"${c.label}"`);
  const flags = [];
  if (c.disabled) flags.push("disabled");
  if (c.readOnly) flags.push("readOnly");
  if (c.checked === true) flags.push("checked");
  else if (c.checked === false) flags.push("unchecked");
  if (c.selected === true) flags.push("selected");
  if (c.pressed === true) flags.push("pressed");
  if (c.expanded === true) flags.push("expanded");
  else if (c.expanded === false) flags.push("collapsed");
  if (c.current) flags.push(`current=${c.current}`);
  if (c.required) flags.push("required");
  if (c.invalid) flags.push("invalid");
  if (c.hasInput === true) flags.push("filled");
  else if (c.hasInput === false) flags.push("empty");
  if (c.sensitive) flags.push(`sensitive=${c.sensitive}`);
  if (c.inDialog) flags.push("dialog");
  if (c.offscreen) flags.push("offscreen");
  if (c.inShadowRoot) flags.push("shadow");
  if (c.frameIndex !== undefined) flags.push(`frame=${c.frameIndex}`);
  const hasSelectedInOpts =
    Array.isArray(c.options) &&
    c.options.some((o) => o.selected && o.label === c.selectedLabel);
  if (c.selectedLabel && !hasSelectedInOpts) {
    flags.push(`selected="${c.selectedLabel}"`);
  }
  if (c.fileInput) {
    flags.push(
      `file(${c.fileInput.hasFiles ? `hasFiles=${c.fileInput.fileCount ?? 1}` : "noFiles"}${c.fileInput.accept ? `,accept=${c.fileInput.accept}` : ""})`,
    );
  }
  if (flags.length > 0) parts.push(`[${flags.join(", ")}]`);
  if (Array.isArray(c.options) && c.options.length > 0) {
    const opts = c.options
      .map((o) => `${o.selected ? "*" : ""}${o.disabled ? "~" : ""}${o.label}`)
      .join(" | ");
    parts.push(`opts=[${opts}]`);
  }
  const ctx = [];
  if (c.group) ctx.push(`group: ${c.group}`);
  if (c.rowText && c.rowText !== c.label && !tableCoveredRefs.has(c.ref)) {
    ctx.push(`row: ${c.rowText}`);
  }
  if (c.description) ctx.push(`desc: ${c.description}`);
  if (ctx.length > 0) parts.push(`(${ctx.join("; ")})`);
  if (c.hrefOriginPath) parts.push(`-> ${compactHref(c.hrefOriginPath, pageOrigin)}`);
  return parts.join(" ");
};

/**
 * Formats a sanitized observation into a compact, high-signal plain-text
 * representation preserving 100% of labels, group/row context, consequences,
 * dark patterns, input occupancy, and options while eliminating repeated JSON
 * syntax overhead and collapsing unchanged boilerplate navigation links on
 * same-page follow-up turns.
 */
export function formatObservationCompact(
  observation,
  { previousObservation = null, maxTextChars = 4000 } = {},
) {
  if (!observation || typeof observation !== "object") return "PAGE: (empty)";
  const lines = [];
  const urlOriginPath = String(observation.urlOriginPath ?? "");
  let pageOrigin = "";
  try {
    if (urlOriginPath) pageOrigin = new URL(urlOriginPath).origin;
  } catch {}
  const headerParts = [`PAGE: ${urlOriginPath || "(unknown)"}`];
  if (observation.title) headerParts.push(`Title: ${observation.title}`);
  if (observation.pageHeading && observation.pageHeading !== observation.title) {
    headerParts.push(`Heading: ${observation.pageHeading}`);
  }
  lines.push(headerParts.join(" | "));

  const blockers = Array.isArray(observation.blockers) ? observation.blockers : [];
  if (blockers.length > 0) {
    lines.push("BLOCKERS:");
    for (const b of blockers) {
      const mode = b.autoDismissible
        ? "autoDismissible"
        : "no-auto-dismiss (do NOT call dismiss_blocker)";
      const refs = [
        b.rejectRef ? `rejectRef=${b.rejectRef}` : "",
        b.ref ? `ref=${b.ref}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `- ${b.kind} (${b.covers ?? "partial"}, ${mode}${refs ? `, ${refs}` : ""})${b.text ? `: "${b.text}"` : ""}`,
      );
    }
  }

  const darkPatterns = Array.isArray(observation.darkPatterns)
    ? observation.darkPatterns
    : [];
  if (darkPatterns.length > 0) {
    lines.push("DARK PATTERNS:");
    for (const dp of darkPatterns) {
      const refTag = dp.ref ?? dp.dismissRef ?? "";
      lines.push(
        `- ${dp.kind}${refTag ? ` ${refTag}` : ""}${dp.label ? ` "${dp.label}"` : ""}${dp.text && dp.text !== dp.label ? ` — ${dp.text}` : ""}`,
      );
    }
  }

  const fileInputs = Array.isArray(observation.fileInputs)
    ? observation.fileInputs
    : [];
  if (fileInputs.length > 0) {
    lines.push("FILE INPUTS:");
    for (const fi of fileInputs) {
      const refTag = fi.ref ?? fi.triggerRef ?? "file";
      lines.push(
        `- ${refTag} "${fi.label ?? "File upload"}" [hasFiles=${fi.hasFiles === true}${fi.accept ? `, accept=${fi.accept}` : ""}${fi.multiple ? ", multiple" : ""}]`,
      );
    }
  }

  const controls = Array.isArray(observation.controls) ? observation.controls : [];
  const landmarks = Array.isArray(observation.landmarks) ? observation.landmarks : [];
  const samePage =
    Boolean(previousObservation) &&
    urlOriginPath.length > 0 &&
    previousObservation.urlOriginPath === urlOriginPath &&
    (previousObservation.pageHeading ?? null) === (observation.pageHeading ?? null);

  let unchangedNavControls = [];
  let activeControls = controls;
  if (samePage && controls.length > 4) {
    const boilerplateRefs = new Set();
    const contentRefs = new Set();
    for (const lm of landmarks) {
      const targetSet = ["navigation", "banner", "contentinfo"].includes(lm.role)
        ? boilerplateRefs
        : contentRefs;
      for (const ref of lm.actionRefs ?? []) targetSet.add(ref);
    }
    const prevBySig = new Set(
      (Array.isArray(previousObservation.controls)
        ? previousObservation.controls
        : []
      ).map(controlNavSignature),
    );
    const navOnly = [];
    const rest = [];
    for (const c of controls) {
      const isBoilerplateNav =
        boilerplateRefs.has(c.ref) &&
        !contentRefs.has(c.ref) &&
        !c.inDialog &&
        (c.consequence === "navigate" || c.consequence === "observe") &&
        prevBySig.has(controlNavSignature(c));
      if (isBoilerplateNav) navOnly.push(c);
      else rest.push(c);
    }
    if (navOnly.length >= 3) {
      unchangedNavControls = navOnly;
      activeControls = rest;
    }
  }

  const tables = Array.isArray(observation.tables) ? observation.tables : [];
  const tableCoveredRefs = new Set();
  for (const tbl of tables) {
    for (const row of tbl.rows ?? []) {
      if ((row.cells ?? []).length > 0) {
        for (const ref of row.actionRefs ?? []) tableCoveredRefs.add(ref);
      }
    }
  }

  if (unchangedNavControls.length > 0) {
    lines.push(
      `NAV (unchanged): ${unchangedNavControls.map((c) => `${c.ref} "${c.label}"`).join(" | ")}`,
    );
  }
  if (activeControls.length > 0) {
    lines.push(
      `CONTROLS${observation.truncatedControls ? ` (+${observation.truncatedControls} offscreen omitted)` : ""}:`,
    );
    for (const c of activeControls) {
      lines.push(formatControlLine(c, pageOrigin, tableCoveredRefs));
    }
  }

  const coveredLines = new Set();
  const markCovered = (text) => {
    const norm = normalizeWhitespace(text).toLowerCase();
    if (norm) coveredLines.add(norm);
  };
  if (observation.pageHeading) markCovered(observation.pageHeading);

  const cards = Array.isArray(observation.cards) ? observation.cards : [];
  if (cards.length > 0) {
    lines.push("CARDS:");
    for (const card of cards) {
      if (card.heading) markCovered(card.heading);
      for (const tl of card.textLines ?? []) markCovered(tl);
      const body = (card.textLines ?? []).join(" | ");
      const refs = card.actionRefs?.length ? ` [refs: ${card.actionRefs.join(", ")}]` : "";
      const dp = card.darkPatterns?.length ? ` [DARK: ${card.darkPatterns.join(",")}]` : "";
      const badges = card.badges?.length ? ` [${card.badges.join(",")}]` : "";
      lines.push(
        `- ${card.heading ? `${card.heading}: ` : ""}${body}${badges}${dp}${refs}`,
      );
    }
  }

  if (tables.length > 0) {
    lines.push("TABLES:");
    for (const tbl of tables) {
      const name = tbl.caption || tbl.heading || "Table";
      markCovered(name);
      const cols = (tbl.columns ?? []).join(" | ");
      if (cols) markCovered(cols);
      lines.push(`- ${name}${cols ? ` (${cols})` : ""}:`);
      for (const row of tbl.rows ?? []) {
        const joined = (row.cells ?? []).join(" | ");
        markCovered(joined);
        markCovered((row.cells ?? []).join(" "));
        const refs = row.actionRefs?.length ? ` [refs: ${row.actionRefs.join(", ")}]` : "";
        lines.push(`  * ${joined}${refs}`);
      }
    }
  }

  const headings = Array.isArray(observation.headings) ? observation.headings : [];
  const uniqueHeadings = headings.filter(
    (h) => h?.text && !coveredLines.has(normalizeWhitespace(h.text).toLowerCase()),
  );
  if (uniqueHeadings.length > 0) {
    for (const h of uniqueHeadings) markCovered(h.text);
    lines.push(
      `HEADINGS: ${uniqueHeadings.map((h) => `h${h.level}:${h.text}`).join(" | ")}`,
    );
  }

  const rawText = String(observation.textExcerpt ?? "");
  if (rawText.trim()) {
    const remaining = [];
    for (const rawLine of rawText.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (coveredLines.has(normalizeWhitespace(trimmed).toLowerCase())) continue;
      remaining.push(trimmed);
    }
    if (remaining.length > 0) {
      const joined = remaining.join("\n");
      const clipped =
        joined.length > maxTextChars
          ? `${joined.slice(0, maxTextChars)}\n[truncated ${joined.length - maxTextChars} chars]`
          : joined;
      lines.push("TEXT:");
      lines.push(clipped);
    }
  }

  return lines.join("\n");
}

/**
 * Formats the full planner turn input (goal, constraints, warnings, memory,
 * recent history, and compact observation) for LLM consumption.
 */
export function formatPlannerPrompt(input, { maxTextChars = 4000 } = {}) {
  const lines = [];
  const goalObj = input?.goal;
  const instruction =
    typeof goalObj === "string"
      ? goalObj
      : String(goalObj?.instruction ?? "");
  const constraints = Array.isArray(goalObj?.constraints)
    ? goalObj.constraints.filter((c) => typeof c === "string" && c.trim())
    : [];
  lines.push(`GOAL: ${instruction}`);
  if (constraints.length > 0) {
    lines.push(`CONSTRAINTS: ${constraints.join(" | ")}`);
  }
  const stepIndex = Number.isInteger(input?.stepIndex) ? input.stepIndex : 0;
  const maxSteps = Number.isInteger(input?.maxSteps) ? input.maxSteps : 25;
  lines.push(`STEP: ${stepIndex + 1}/${maxSteps}`);

  const hasStructuredDarkPatterns =
    Array.isArray(input?.observation?.darkPatterns) &&
    input.observation.darkPatterns.length > 0;
  const filteredWarnings = (Array.isArray(input?.warnings) ? input.warnings : []).filter(
    (w) => !(hasStructuredDarkPatterns && typeof w === "string" && w.startsWith("Dark pattern (")),
  );
  if (filteredWarnings.length > 0) {
    lines.push("WARNINGS:");
    for (const w of filteredWarnings) lines.push(`- ${w}`);
  }
  if (Array.isArray(input?.userAnswers) && input.userAnswers.length > 0) {
    lines.push("USER ANSWERS:");
    for (const ua of input.userAnswers) {
      lines.push(`- Q: ${ua.question} -> A: ${ua.answer}`);
    }
  }
  if (Array.isArray(input?.memoryNotes) && input.memoryNotes.length > 0) {
    lines.push("MEMORY:");
    for (const note of input.memoryNotes) lines.push(`- ${note}`);
  }
  if (Array.isArray(input?.history) && input.history.length > 0) {
    lines.push("HISTORY:");
    for (const h of input.history.slice(-10)) {
      const val = h.value !== undefined ? `="${h.value}"` : "";
      const target = h.target ? ` "${h.target}"` : "";
      const changes = [
        h.urlChanged ? "url" : "",
        h.domChanged ? "dom" : "",
        h.downloaded ? "download" : "",
      ]
        .filter(Boolean)
        .join("+");
      const note = h.note
        ? ` [note: ${h.note}]`
        : h.reason
          ? ` [${String(h.reason).slice(0, 100)}]`
          : "";
      const err = h.error ? ` (${h.error})` : h.detail ? ` (${h.detail})` : "";
      lines.push(
        `${(h.stepIndex ?? 0) + 1}. ${h.action}${target}${val} -> ${h.outcome ?? "ok"}${changes ? ` (${changes})` : ""}${err}${note}`,
      );
    }
  }

  lines.push(
    formatObservationCompact(input?.observation, {
      previousObservation: input?.previousObservation ?? null,
      maxTextChars,
    }),
  );
  return lines.join("\n");
}

const VALID_ACTION_KINDS = new Set([
  "click",
  "fill",
  "fill_fields",
  "select",
  "scroll",
  "follow",
  "dismiss_blocker",
  "go_back",
  "request_handoff",
  "ask_user",
  "request_host_port",
  "complete",
  "block",
]);

const VALID_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const VALID_PORTS = new Set([
  "file_upload",
  "observe_download",
  "calendar_reminder",
  "verification_channel",
]);

const normalizeRef = (value) =>
  value.trim().replace(/^\[(e\d+)\]$/i, (_, id) => id.toLowerCase()).replace(/^E(\d+)$/, "e$1");

const parseJsonLoose = (slice) => {
  try {
    return { ok: true, value: JSON.parse(slice) };
  } catch (strictErr) {
    const cleaned = slice.replace(/,\s*([}\]])/g, "$1");
    if (cleaned !== slice) {
      try {
        return { ok: true, value: JSON.parse(cleaned) };
      } catch {}
    }
    return { ok: false, error: strictErr };
  }
};

const extractBalancedJsonObjects = (text) => {
  const candidates = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
};

/**
 * Strict boundary parser validating planner JSON into a typed `PlannerAction`.
 * Tolerates reasoning tags, markdown fences, surrounding prose, and trailing
 * commas while strictly enforcing the action schema.
 */
export function parsePlannerAction(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    if (cleaned.includes("</think>")) {
      cleaned = cleaned.slice(cleaned.lastIndexOf("</think>") + 8).trim();
    }
    const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
    const searchPool = fenceMatch ? [fenceMatch[1].trim(), cleaned] : [cleaned];
    let parsedObj = null;
    let lastErr = null;
    for (const source of searchPool) {
      const balanced = extractBalancedJsonObjects(source);
      for (const slice of balanced) {
        const res = parseJsonLoose(slice);
        if (res.ok && res.value && typeof res.value === "object" && !Array.isArray(res.value)) {
          parsedObj = res.value;
          if (typeof res.value.kind === "string" || typeof res.value.action === "string") break;
        } else if (!res.ok) {
          lastErr = res.error;
        }
      }
      if (parsedObj) break;
      const start = source.indexOf("{");
      const end = source.lastIndexOf("}");
      if (start >= 0 && end > start) {
        const res = parseJsonLoose(source.slice(start, end + 1));
        if (res.ok) {
          parsedObj = res.value;
          break;
        }
        lastErr = res.error;
      }
    }
    if (!parsedObj) {
      return {
        ok: false,
        error: lastErr
          ? `Invalid planner JSON: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
          : "Planner output did not contain a JSON object.",
      };
    }
    obj = parsedObj;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj))
    return { ok: false, error: "Planner action must be a JSON object." };
  const kind = obj.kind ?? obj.action;
  if (typeof kind !== "string" || !VALID_ACTION_KINDS.has(kind))
    return { ok: false, error: `Unsupported planner action kind: ${String(kind)}` };
  const reason =
    typeof obj.reason === "string" && obj.reason.trim()
      ? obj.reason.trim()
      : "Planner step";
  const rawNote =
    typeof obj.note === "string"
      ? obj.note
      : typeof obj.remember === "string"
        ? obj.remember
        : "";
  const note = rawNote.trim() ? rawNote.trim().slice(0, 240) : undefined;
  const ok = (action) => ({
    ok: true,
    action: note ? { ...action, note } : action,
  });

  switch (kind) {
    case "click":
    case "follow":
      if (typeof obj.ref !== "string" || !obj.ref.trim())
        return { ok: false, error: `${kind} requires a non-empty ref.` };
      return ok({
        kind,
        ref: normalizeRef(obj.ref),
        reason,
        ...(typeof obj.expectedEffect === "string"
          ? { expectedEffect: obj.expectedEffect.trim() }
          : {}),
      });
    case "fill":
    case "select":
      if (typeof obj.ref !== "string" || !obj.ref.trim())
        return { ok: false, error: `${kind} requires a non-empty ref.` };
      if (typeof obj.text !== "string") {
        if (typeof obj.value === "string") {
          return ok({ kind, ref: normalizeRef(obj.ref), text: obj.value, reason });
        }
        return { ok: false, error: `${kind} requires a string text.` };
      }
      return ok({ kind, ref: normalizeRef(obj.ref), text: obj.text, reason });
    case "fill_fields": {
      if (!Array.isArray(obj.fields) || obj.fields.length === 0)
        return { ok: false, error: "fill_fields requires a non-empty fields array." };
      if (obj.fields.length > 16)
        return { ok: false, error: "fill_fields supports at most 16 fields per batch." };
      const fields = [];
      for (const item of obj.fields) {
        if (!item || typeof item !== "object" || Array.isArray(item))
          return { ok: false, error: "fill_fields entries must be objects with ref and value." };
        if (typeof item.ref !== "string" || !item.ref.trim())
          return { ok: false, error: "Each fill_fields entry requires a non-empty ref." };
        const val = typeof item.value === "string" ? item.value : typeof item.text === "string" ? item.text : null;
        if (val === null)
          return { ok: false, error: "Each fill_fields entry requires a string value." };
        const mode = item.mode === "fill" || item.mode === "select" ? item.mode : undefined;
        fields.push({
          ref: normalizeRef(item.ref),
          value: val,
          ...(mode ? { mode } : {}),
        });
      }
      return ok({ kind, fields, reason });
    }
    case "scroll":
      if (typeof obj.direction !== "string" || !VALID_DIRECTIONS.has(obj.direction))
        return {
          ok: false,
          error: "scroll requires direction: up | down | left | right.",
        };
      return ok({
        kind,
        direction: obj.direction,
        ...(typeof obj.ref === "string" && obj.ref.trim()
          ? { ref: normalizeRef(obj.ref) }
          : {}),
        reason,
      });
    case "dismiss_blocker":
      return ok({
        kind,
        ...(Number.isInteger(obj.blockerIndex)
          ? { blockerIndex: obj.blockerIndex }
          : {}),
        reason,
      });
    case "go_back":
      return ok({ kind, reason });
    case "request_handoff":
      if (
        typeof obj.handoffKind !== "string" ||
        !HANDOFF_KINDS.includes(obj.handoffKind)
      )
        return {
          ok: false,
          error: `request_handoff requires valid handoffKind, got ${String(obj.handoffKind)}`,
        };
      return ok({
        kind,
        handoffKind: obj.handoffKind,
        summary:
          typeof obj.summary === "string" && obj.summary.trim()
            ? obj.summary.trim()
            : reason,
        ...(typeof obj.ref === "string" && obj.ref.trim()
          ? { ref: normalizeRef(obj.ref) }
          : {}),
        ...(obj.details && typeof obj.details === "object"
          ? { details: obj.details }
          : {}),
        reason,
      });
    case "ask_user": {
      const question =
        typeof obj.question === "string" ? obj.question.trim() : "";
      const options = Array.isArray(obj.options)
        ? obj.options.filter((o) => typeof o === "string" && o.trim()).slice(0, 6)
        : [];
      if (!question) return { ok: false, error: "ask_user requires a question." };
      return ok({ kind, question, options, reason });
    }
    case "request_host_port":
      if (typeof obj.port !== "string" || !VALID_PORTS.has(obj.port))
        return { ok: false, error: `Unsupported host port: ${String(obj.port)}` };
      return ok({
        kind,
        port: obj.port,
        payload:
          obj.payload && typeof obj.payload === "object" ? obj.payload : {},
        reason,
      });
    case "complete": {
      const summary =
        typeof obj.summary === "string" ? obj.summary.trim() : "";
      const quotes = Array.isArray(obj.quotes)
        ? obj.quotes
            .filter((q) => typeof q === "string" && q.trim())
            .map((q) => q.trim())
        : [];
      if (!summary) return { ok: false, error: "complete requires a summary." };
      return ok({
        kind,
        summary,
        quotes,
        ...(obj.extractedFacts && typeof obj.extractedFacts === "object"
          ? { extractedFacts: obj.extractedFacts }
          : {}),
      });
    }
    case "block":
      return ok({
        kind,
        reason,
        ...(typeof obj.handoffKind === "string" &&
        HANDOFF_KINDS.includes(obj.handoffKind)
          ? { handoffKind: obj.handoffKind }
          : {}),
      });
    default:
      return { ok: false, error: `Unhandled action kind: ${kind}` };
  }
}

const extractSnapshotCorpus = (snapshot) => {
  if (typeof snapshot === "string") return normalizeWhitespace(snapshot).toLowerCase();
  const corpusParts = [
    String(snapshot?.title ?? ""),
    String(snapshot?.text ?? ""),
  ];
  const sr = snapshot?.structuredRegions;
  if (sr) {
    for (const h of sr.headings ?? []) corpusParts.push(String(h.text ?? ""));
    for (const t of sr.tables ?? []) {
      for (const r of t.rows ?? []) corpusParts.push((r.cells ?? []).join(" "));
    }
    for (const c of sr.cards ?? []) {
      if (c.heading) corpusParts.push(String(c.heading));
      corpusParts.push((c.textLines ?? []).join(" "));
    }
  }
  return normalizeWhitespace(corpusParts.join(" ")).toLowerCase();
};

const stripOptionalPunctuation = (text) =>
  normalizeWhitespace(text.replace(/[,;:—–]+/g, " ")).toLowerCase();

/**
 * Verifies that claimed completion quotes actually appear on the observed page
 * or across any previously observed snapshots in the trajectory
 * (case-insensitive, whitespace- and punctuation-normalized), preventing
 * hallucinated receipts.
 */
export function verifyCompletionQuotes(quotes, snapshotOrCorpus) {
  const list = Array.isArray(quotes)
    ? quotes.filter((q) => typeof q === "string" && q.trim().length > 0)
    : [];
  if (list.length === 0) return { verified: true, matched: [], missing: [] };
  const corpora = Array.isArray(snapshotOrCorpus)
    ? snapshotOrCorpus.map(extractSnapshotCorpus).filter(Boolean)
    : [extractSnapshotCorpus(snapshotOrCorpus)];
  const softCorpora = corpora.map(stripOptionalPunctuation);
  const matched = [];
  const missing = [];
  for (const quote of list) {
    const norm = normalizeWhitespace(quote).toLowerCase();
    const soft = stripOptionalPunctuation(quote);
    if (
      (norm && corpora.some((corpus) => corpus.includes(norm))) ||
      (soft && softCorpora.some((corpus) => corpus.includes(soft)))
    )
      matched.push(quote);
    else missing.push(quote);
  }
  return { verified: missing.length === 0, matched, missing };
}

/** Serializes telemetry events as zero-PII JSONL (query params & secrets stripped). */
export function formatTelemetryJsonl(events, extraSecrets = []) {
  return (Array.isArray(events) ? events : [])
    .map((event) => {
      const sanitized = {
        ...event,
        urlOriginPath: stripUrlQuery(event.urlOriginPath ?? ""),
        ...(event.targetLabel
          ? { targetLabel: redactSensitiveText(event.targetLabel, extraSecrets) }
          : {}),
        ...(event.narration
          ? { narration: redactSensitiveText(event.narration, extraSecrets) }
          : {}),
        ...(event.detail
          ? { detail: redactSensitiveText(event.detail, extraSecrets) }
          : {}),
      };
      return JSON.stringify(sanitized);
    })
    .join("\n");
}

const DEFAULT_WALKTHROUGH_SYSTEM_PROMPT = `You are a careful, general-purpose web walkthrough planner.
Return EXACTLY ONE valid JSON action object (no prose or markdown outside JSON).

Actions:
- {"kind":"click","ref":"e0","reason":"..."}
- {"kind":"fill","ref":"e1","text":"value","reason":"..."}
- {"kind":"fill_fields","fields":[{"ref":"e1","value":"..."},{"ref":"e2","value":"..."}],"reason":"..."} (batch 2+ benign non-sensitive inputs/selects in 1 turn; NEVER include password/OTP/card/bank/file/commit fields)
- {"kind":"select","ref":"e2","text":"Option label or YYYY-MM-DD","reason":"..."}
- {"kind":"scroll","direction":"down|up|left|right","ref":"e3","reason":"..."} (ref optional)
- {"kind":"follow","ref":"e4","reason":"..."}
- {"kind":"dismiss_blocker","reason":"..."} (ONLY if a blocker is marked autoDismissible; NEVER call on no-auto-dismiss banners)
- {"kind":"go_back","reason":"..."}
- {"kind":"request_handoff","handoffKind":"NeedsPrivateSignIn|NeedsMFA|NeedsCaptcha|NeedsFileUpload|NeedsCommitApproval|NeedsUserDisambiguation","summary":"...","ref":"e5","reason":"..."}
- {"kind":"ask_user","question":"...","options":["A","B"],"reason":"..."}
- {"kind":"request_host_port","port":"file_upload|observe_download|calendar_reminder|verification_channel","payload":{},"reason":"..."}
- {"kind":"complete","summary":"...","quotes":["verbatim page text"],"extractedFacts":{}}
- {"kind":"block","reason":"..."}

Rules:
1. Use ONLY short refs ("e0", "e1") from CONTROLS/NAV — never CSS selectors or HTML ids.
2. Never fill sensitive fields (password, one-time-code, payment-card, bank-account, government-id): emit request_handoff (NeedsPrivateSignIn or NeedsMFA) ONLY while empty (not filled). Once filled or handoff completed in HISTORY, proceed directly to submit/continue.
3. Never click/solve CAPTCHAs: emit request_handoff (NeedsCaptcha). For file uploads without hasFiles=true, emit request_handoff (NeedsFileUpload) or request_host_port (file_upload).
4. Avoid dark patterns unless explicitly requested: skip Sponsored/Ad listings, choose One-Time Purchase over recurring/Subscribe & Save, choose free/zero-fee shipping or payment over paid defaults, uncheck pre-checked AutoPay/paperless/warranty/marketing boxes, and decline upsell modals.
5. Controls marked [COMMIT] are safety-gated; click them only once details are verified on screen. Never overwrite an already-[filled] date input with a guessed date — keep it as-is unless the goal explicitly names a different date.
6. Emit "complete" ONLY after the final action is submitted and the confirmation screen/ID (or all requested read-only facts) is visible — never complete on an unsubmitted checkout/payment/booking form. On multi-tab or multi-page tasks, put verified facts from the current tab into "note" before navigating away.`;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);

const parseRetryAfterMs = (headerValue) => {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(15_000, Math.max(250, Math.round(seconds * 1000)));
  }
  const timestamp = Date.parse(headerValue);
  if (!Number.isNaN(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(15_000, Math.max(250, delta));
  }
  return null;
};

const resolveHeadersOption = async (headersOpt) => {
  if (!headersOpt) return {};
  const resolved =
    typeof headersOpt === "function" ? await headersOpt() : headersOpt;
  return resolved && typeof resolved === "object" ? resolved : {};
};

const addUsage = (a, b) => {
  if (!a && !b) return null;
  return {
    promptTokens: (a?.promptTokens ?? 0) + (b?.promptTokens ?? 0),
    completionTokens: (a?.completionTokens ?? 0) + (b?.completionTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
  };
};

const extractProviderPayload = (data, defaultModel) => {
  if (!data || typeof data !== "object") {
    return { rawContent: "", usage: null, model: defaultModel, finishReason: null };
  }
  // Standard OpenAI-compatible chat/completions envelope
  if (Array.isArray(data.choices) && data.choices.length > 0) {
    const choice = data.choices[0];
    const message = choice?.message ?? {};
    let rawContent = message.content ?? "";
    if (Array.isArray(rawContent)) {
      rawContent = rawContent
        .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
        .join("\n");
    } else if (rawContent && typeof rawContent === "object") {
      rawContent = JSON.stringify(rawContent);
    }
    const rawUsage = data.usage;
    const usage =
      rawUsage && typeof rawUsage === "object"
        ? {
            promptTokens: rawUsage.prompt_tokens ?? rawUsage.promptTokens ?? 0,
            completionTokens:
              rawUsage.completion_tokens ?? rawUsage.completionTokens ?? 0,
            totalTokens:
              rawUsage.total_tokens ??
              rawUsage.totalTokens ??
              (rawUsage.prompt_tokens ?? 0) + (rawUsage.completion_tokens ?? 0),
          }
        : null;
    return {
      rawContent: typeof rawContent === "string" ? rawContent : String(rawContent ?? ""),
      usage,
      model: typeof data.model === "string" && data.model ? data.model : defaultModel,
      finishReason: choice?.finish_reason ?? null,
    };
  }
  // Cloudflare Workers AI native /ai/run envelope ({ result: { response, usage } })
  if (data.result && typeof data.result === "object") {
    const res = data.result;
    let rawContent = res.response ?? res.content ?? "";
    if (rawContent && typeof rawContent === "object") {
      rawContent = JSON.stringify(rawContent);
    }
    const rawUsage = res.usage ?? data.usage;
    const usage =
      rawUsage && typeof rawUsage === "object"
        ? {
            promptTokens: rawUsage.prompt_tokens ?? rawUsage.promptTokens ?? 0,
            completionTokens:
              rawUsage.completion_tokens ?? rawUsage.completionTokens ?? 0,
            totalTokens:
              rawUsage.total_tokens ??
              rawUsage.totalTokens ??
              (rawUsage.prompt_tokens ?? 0) + (rawUsage.completion_tokens ?? 0),
          }
        : null;
    return {
      rawContent: typeof rawContent === "string" ? rawContent : String(rawContent ?? ""),
      usage,
      model:
        typeof res.model === "string" && res.model
          ? res.model
          : typeof data.model === "string" && data.model
            ? data.model
            : defaultModel,
      finishReason: res.finish_reason ?? null,
    };
  }
  return { rawContent: "", usage: null, model: defaultModel, finishReason: null };
};

const CONFIRMATION_OR_DONE_PATTERN =
  /\b(?:confirmation|receipt|thank you|order confirmed|payment submitted|payment scheduled|completed|enrolled|cancelled|canceled)\b/i;

const CONFIRMATION_TEXT_PATTERN =
  /\b(?:confirmation|receipt|thank you|order confirmed|payment submitted|payment scheduled|appointment confirmed|successfully (?:submitted|scheduled|enrolled|cancelled|canceled|updated|completed))\b/i;

const hasConfirmationCode = (text) =>
  typeof text === "string" &&
  (/\b[A-Z]{2,8}-\d{2,}[A-Z0-9-]*\b/.test(text) ||
    /\b(?:confirmation|receipt|reference|order|booking)\s*(?:number|code|id|#)\s*:?\s*#?(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/i.test(
      text,
    ) ||
    /\b(?:confirmation|receipt|reference)\s*:\s*#?(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/i.test(
      text,
    ));

/**
 * Optional bounded decision-model client talking to Clef's `/api/v1/decisions`
 * endpoint for fast link/choice disambiguation without invoking a large LLM.
 */
export function createClefDecisionRouter({
  baseUrl,
  headers,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  minConfidence = 0.88,
  mode = "fast_nav",
}) {
  if (!baseUrl || typeof baseUrl !== "string")
    throw new Error("createClefDecisionRouter requires baseUrl.");
  if (typeof fetchImpl !== "function")
    throw new Error("createClefDecisionRouter requires fetch.");
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/api/v1/decisions`;
  return {
    mode,
    minConfidence,
    async decideChoice({ goal, page, candidates }) {
      const started = Date.now();
      const bounded = (Array.isArray(candidates) ? candidates : [])
        .filter(
          (c) =>
            c &&
            typeof c.id === "string" &&
            /^[A-Za-z0-9_.-]{1,64}$/.test(c.id) &&
            c.id !== "none" &&
            typeof c.label === "string" &&
            c.label.trim().length > 0,
        )
        .slice(0, 16)
        .map((c) => ({
          id: c.id,
          label: redactSensitiveText(c.label.trim()).slice(0, 300),
        }));
      if (!goal || bounded.length === 0) {
        return { status: "unavailable", latencyMs: Date.now() - started };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resolvedHeaders = await resolveHeadersOption(headers);
        const body = {
          kind: "choice",
          goal: redactSensitiveText(String(goal)).slice(0, 2000),
          ...(typeof page === "string" && page.trim()
            ? { page: redactSensitiveText(page).slice(0, 16_000) }
            : {}),
          candidates: bounded,
        };
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...resolvedHeaders,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) return { status: "unavailable", latencyMs };
        const data = await res.json().catch(() => null);
        if (!data || data.status !== "ok" || data.kind !== "choice") {
          return { status: "unavailable", latencyMs };
        }
        const validChoice =
          data.choice === null || bounded.some((c) => c.id === data.choice);
        if (!validChoice) return { status: "unavailable", latencyMs };
        return {
          status: "ok",
          choice: data.choice,
          confidence:
            typeof data.confidence === "number" ? data.confidence : 0,
          probabilities:
            data.probabilities && typeof data.probabilities === "object"
              ? data.probabilities
              : undefined,
          model: typeof data.model === "string" ? data.model : null,
          latencyMs,
        };
      } catch {
        return { status: "unavailable", latencyMs: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Provider-agnostic OpenAI-compatible chat-completions planner (works with
 * Cerebras, OpenAI, Cloudflare Workers AI / Clef, Ollama, vLLM, etc.).
 * Supports compact prompts, graceful `response_format` fallback
 * (`json_schema` -> `json_object` -> prompt-only), 1-shot malformed-JSON
 * repair retry, custom request/response hooks, and optional bounded Clef
 * decision routing. Zero hardcoded models, zero site-specific prompts.
 */
export function createOpenAICompatiblePlanner({
  baseUrl,
  endpoint: explicitEndpoint,
  apiKey,
  model,
  fetch: fetchImpl = globalThis.fetch,
  temperature = 0,
  maxTokens = 2048,
  timeoutMs = 45000,
  maxRetries = 3,
  retryBaseDelayMs = 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  responseFormat = "json_object",
  enableFallbackResponseFormat = true,
  maxJsonRepairs = 1,
  promptFormat = "compact",
  disableReasoning,
  reasoningEffort,
  chatTemplateKwargs,
  extraBody,
  extraHeaders,
  headers: headersOption,
  transformRequest,
  transformResponse,
  decisionRouter,
  systemPromptSuffix,
}) {
  if (!explicitEndpoint && (!baseUrl || typeof baseUrl !== "string"))
    throw new Error("createOpenAICompatiblePlanner requires baseUrl or endpoint.");
  if (!model || typeof model !== "string")
    throw new Error("createOpenAICompatiblePlanner requires model.");
  if (typeof fetchImpl !== "function")
    throw new Error("createOpenAICompatiblePlanner requires fetch.");

  const defaultEndpoint =
    explicitEndpoint || `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const isWorkersAiEndpoint =
    /api\.cloudflare\.com\/client\/v4\/accounts\/.+\/ai\/|workers\.dev/i.test(
      defaultEndpoint,
    ) || model.startsWith("@cf/");
  const systemContent = systemPromptSuffix
    ? `${DEFAULT_WALKTHROUGH_SYSTEM_PROMPT}\n\n${systemPromptSuffix}`
    : DEFAULT_WALKTHROUGH_SYSTEM_PROMPT;

  // Build ordered response_format fallback chain remembered across calls
  const formatChain = (() => {
    if (!responseFormat) return [null];
    if (responseFormat === "json_object") {
      return enableFallbackResponseFormat
        ? [{ type: "json_object" }, null]
        : [{ type: "json_object" }];
    }
    if (typeof responseFormat === "object") {
      if (!enableFallbackResponseFormat) return [responseFormat];
      return responseFormat.type === "json_schema"
        ? [responseFormat, { type: "json_object" }, null]
        : [responseFormat, null];
    }
    return [null];
  })();
  let activeFormatIndex = 0;
  let dropDisableReasoning = false;
  let dropReasoningEffort = false;
  let dropChatTemplateKwargs = false;

  const invokeModel = async (messages, input) => {
    const retries = Math.max(0, Number.isInteger(maxRetries) ? maxRetries : 3);
    const dynamicHeaders = await resolveHeadersOption(headersOption);
    const baseHeaders = {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
      ...dynamicHeaders,
    };

    let formatSwitches = 0;
    const maxFormatSwitches = formatChain.length + 3;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const currentFormat = formatChain[activeFormatIndex] ?? null;
      const mergedChatTemplateKwargs =
        !dropChatTemplateKwargs &&
        (chatTemplateKwargs || (disableReasoning === true && isWorkersAiEndpoint))
          ? {
              ...(disableReasoning === true && isWorkersAiEndpoint
                ? { enable_thinking: false }
                : {}),
              ...(chatTemplateKwargs && typeof chatTemplateKwargs === "object"
                ? chatTemplateKwargs
                : {}),
            }
          : null;
      let reqEndpoint = defaultEndpoint;
      let reqHeaders = { ...baseHeaders };
      let reqBody = {
        model,
        temperature,
        max_tokens: maxTokens,
        messages,
        ...(currentFormat ? { response_format: currentFormat } : {}),
        ...(disableReasoning === true &&
        !isWorkersAiEndpoint &&
        !dropDisableReasoning
          ? { disable_reasoning: true }
          : {}),
        ...(mergedChatTemplateKwargs
          ? { chat_template_kwargs: mergedChatTemplateKwargs }
          : {}),
        ...(typeof reasoningEffort === "string" && !dropReasoningEffort
          ? { reasoning_effort: reasoningEffort }
          : {}),
        ...(extraBody && typeof extraBody === "object" ? extraBody : {}),
      };
      if (typeof transformRequest === "function") {
        const transformed = await transformRequest({
          endpoint: reqEndpoint,
          headers: reqHeaders,
          body: reqBody,
          input,
        });
        if (transformed && typeof transformed === "object") {
          if (typeof transformed.endpoint === "string")
            reqEndpoint = transformed.endpoint;
          if (transformed.headers && typeof transformed.headers === "object")
            reqHeaders = { ...reqHeaders, ...transformed.headers };
          if (transformed.body && typeof transformed.body === "object")
            reqBody = transformed.body;
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(reqEndpoint, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(reqBody),
          signal: controller.signal,
        });
        if (!response.ok) {
          if (
            (response.status === 400 || response.status === 422) &&
            enableFallbackResponseFormat &&
            formatSwitches < maxFormatSwitches
          ) {
            const errText = await response
              .text()
              .then((t) => t.slice(0, 1024))
              .catch(() => "");
            let downgraded = false;
            if (
              disableReasoning === true &&
              !isWorkersAiEndpoint &&
              !dropDisableReasoning &&
              /disable_reasoning|unknown\s+(?:field|param)|unrecognized|extra_forbidden/i.test(
                errText,
              )
            ) {
              dropDisableReasoning = true;
              downgraded = true;
            }
            if (
              mergedChatTemplateKwargs &&
              !dropChatTemplateKwargs &&
              /chat_template_kwargs|enable_thinking|unknown\s+(?:field|param)|unrecognized|extra_forbidden/i.test(
                errText,
              )
            ) {
              dropChatTemplateKwargs = true;
              downgraded = true;
            }
            if (
              typeof reasoningEffort === "string" &&
              !dropReasoningEffort &&
              /reasoning_effort|unknown\s+(?:field|param)|unrecognized|extra_forbidden/i.test(
                errText,
              )
            ) {
              dropReasoningEffort = true;
              downgraded = true;
            }
            if (
              !downgraded &&
              currentFormat !== null &&
              activeFormatIndex < formatChain.length - 1
            ) {
              activeFormatIndex++;
              downgraded = true;
            }
            if (downgraded) {
              formatSwitches++;
              attempt--;
              clearTimeout(timer);
              continue;
            }
          }
          if (
            RETRYABLE_HTTP_STATUSES.has(response.status) &&
            attempt < retries
          ) {
            const retryAfter = parseRetryAfterMs(
              response.headers?.get?.("retry-after"),
            );
            const delayMs =
              retryAfter ??
              Math.min(
                15_000,
                retryBaseDelayMs * 2 ** attempt +
                  Math.floor(Math.random() * Math.min(250, retryBaseDelayMs)),
              );
            clearTimeout(timer);
            await sleep(delayMs);
            continue;
          }
          return {
            ok: false,
            error: `Planner HTTP ${response.status}`,
            usage: null,
            model,
          };
        }
        let data;
        try {
          data = await response.json();
        } catch (jsonErr) {
          if (attempt < retries) {
            clearTimeout(timer);
            await sleep(Math.min(15_000, retryBaseDelayMs * 2 ** attempt));
            continue;
          }
          return {
            ok: false,
            error: `Planner JSON decode failed: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
            usage: null,
            model,
          };
        }
        const extracted =
          typeof transformResponse === "function"
            ? (() => {
                const custom = transformResponse(data, input);
                if (custom && typeof custom === "object") {
                  return {
                    rawContent:
                      typeof custom.content === "string"
                        ? custom.content
                        : custom.content != null
                          ? JSON.stringify(custom.content)
                          : "",
                    usage: custom.usage ?? null,
                    model: custom.model ?? model,
                    finishReason: custom.finishReason ?? null,
                  };
                }
                return extractProviderPayload(data, model);
              })()
            : extractProviderPayload(data, model);
        return { ok: true, ...extracted };
      } catch (error) {
        if (attempt < retries) {
          const delayMs = Math.min(15_000, retryBaseDelayMs * 2 ** attempt);
          clearTimeout(timer);
          await sleep(delayMs);
          continue;
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          usage: null,
          model,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, error: "Planner failed after retries.", usage: null, model };
  };

  const tryFastDecisionRoute = async (input) => {
    if (
      !decisionRouter ||
      typeof decisionRouter.decideChoice !== "function" ||
      decisionRouter.mode === "off"
    ) {
      return null;
    }
    const obs = input?.observation;
    const controls = Array.isArray(obs?.controls) ? obs.controls : [];
    const warnings = Array.isArray(input?.warnings) ? input.warnings : [];
    const darkPatterns = Array.isArray(obs?.darkPatterns) ? obs.darkPatterns : [];
    if (warnings.length > 0 || darkPatterns.length > 0) return null;
    if ((obs?.blockers ?? []).length > 0 || (obs?.fileInputs ?? []).length > 0)
      return null;
    const headingAndTitle = `${obs?.title ?? ""} ${obs?.pageHeading ?? ""}`;
    if (CONFIRMATION_OR_DONE_PATTERN.test(headingAndTitle)) return null;
    const hasEditableOrSensitive = controls.some(
      (c) =>
        c.sensitive ||
        c.consequence === "person_only" ||
        c.hasInput === false ||
        ["input", "textarea", "select"].includes(c.tag),
    );
    if (hasEditableOrSensitive) return null;
    const safeNavControls = controls.filter(
      (c) =>
        !c.disabled &&
        (c.consequence === "navigate" || c.consequence === "observe") &&
        c.label &&
        ["a", "button", "summary"].includes(c.tag),
    );
    if (safeNavControls.length < 2 || safeNavControls.length > 16) return null;
    const goalText =
      typeof input?.goal === "string"
        ? input.goal
        : [input?.goal?.instruction ?? "", ...(input?.goal?.constraints ?? [])]
            .filter(Boolean)
            .join(" ");
    const decision = await decisionRouter.decideChoice({
      goal: goalText,
      page: formatObservationCompact(obs, { maxTextChars: 3000 }),
      candidates: safeNavControls.map((c) => ({
        id: c.ref,
        label: c.group ? `${c.label} (${c.group})` : c.label,
      })),
    });
    const threshold =
      typeof decisionRouter.minConfidence === "number"
        ? decisionRouter.minConfidence
        : 0.88;
    if (
      decision?.status === "ok" &&
      typeof decision.choice === "string" &&
      (decision.confidence ?? 0) >= threshold
    ) {
      const chosen = safeNavControls.find((c) => c.ref === decision.choice);
      if (chosen) {
        if (decisionRouter.mode === "hint") {
          return { hint: `${chosen.ref} "${chosen.label}" (confidence ${(decision.confidence ?? 0).toFixed(2)})` };
        }
        return {
          action: {
            kind: chosen.tag === "a" && chosen.hrefOriginPath ? "follow" : "click",
            ref: chosen.ref,
            reason: `Bounded decision choice (${((decision.confidence ?? 0) * 100).toFixed(0)}% confidence)`,
          },
          latencyMs: decision.latencyMs ?? 0,
          tokenUsage: null,
          usage: null,
          model: decision.model ?? "clef-decisions",
        };
      }
    }
    return null;
  };

  return {
    async plan(input) {
      const started = Date.now();
      const routed = await tryFastDecisionRoute(input);
      if (routed?.action) return routed;

      const userContent =
        promptFormat === "json"
          ? JSON.stringify({
              goal: input.goal,
              step: `${input.stepIndex + 1}/${input.maxSteps}`,
              observation: input.observation,
              ...(input.memoryNotes?.length ? { memoryNotes: input.memoryNotes } : {}),
              ...(input.warnings?.length ? { warnings: input.warnings } : {}),
              ...(input.history?.length ? { recentHistory: input.history.slice(-12) } : {}),
              ...(input.userAnswers?.length ? { userAnswers: input.userAnswers } : {}),
              ...(routed?.hint ? { suggestedChoice: routed.hint } : {}),
            })
          : routed?.hint
            ? `${formatPlannerPrompt(input)}\nSUGGESTED CHOICE: ${routed.hint}`
            : formatPlannerPrompt(input);

      const baseMessages = [
        { role: "system", content: systemContent },
        { role: "user", content: userContent },
      ];
      const first = await invokeModel(baseMessages, input);
      if (!first.ok) {
        return {
          action: null,
          parseError: first.error,
          latencyMs: Date.now() - started,
          tokenUsage: first.usage,
          usage: first.usage,
          model: first.model ?? model,
        };
      }
      if (!String(first.rawContent).trim() && first.finishReason === "length") {
        return {
          action: null,
          parseError:
            "Planner output truncated (finish_reason=length); increase maxTokens or disable reasoning.",
          latencyMs: Date.now() - started,
          tokenUsage: first.usage,
          usage: first.usage,
          model: first.model ?? model,
        };
      }
      const parsed = parsePlannerAction(first.rawContent);
      if (parsed.ok) {
        return {
          action: parsed.action,
          latencyMs: Date.now() - started,
          tokenUsage: first.usage,
          usage: first.usage,
          model: first.model ?? model,
        };
      }

      // Automatic 1-shot malformed-JSON repair retry
      let totalUsage = first.usage;
      let resolvedModel = first.model ?? model;
      let lastError = parsed.error;
      let lastRaw = first.rawContent;
      const repairs = Math.max(0, Number.isInteger(maxJsonRepairs) ? maxJsonRepairs : 1);
      for (let repairAttempt = 0; repairAttempt < repairs; repairAttempt++) {
        const repairMessages = [
          ...baseMessages,
          { role: "assistant", content: String(lastRaw ?? "").slice(0, 1200) },
          {
            role: "user",
            content: `Your previous response could not be parsed (${lastError}). Reply with ONLY ONE valid JSON action object matching the allowed schema (no markdown, no explanation).`,
          },
        ];
        const retry = await invokeModel(repairMessages, input);
        totalUsage = addUsage(totalUsage, retry.usage);
        if (retry.model) resolvedModel = retry.model;
        if (!retry.ok) {
          lastError = `${lastError}; repair failed: ${retry.error}`;
          break;
        }
        const reparsed = parsePlannerAction(retry.rawContent);
        if (reparsed.ok) {
          return {
            action: reparsed.action,
            latencyMs: Date.now() - started,
            tokenUsage: totalUsage,
            usage: totalUsage,
            model: resolvedModel,
          };
        }
        lastError = reparsed.error;
        lastRaw = retry.rawContent;
      }

      return {
        action: null,
        parseError: lastError,
        latencyMs: Date.now() - started,
        tokenUsage: totalUsage,
        usage: totalUsage,
        model: resolvedModel,
      };
    },
  };
}

const MONTH_NAME_TO_NUM = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const formatIsoDate = (year, month, day) => {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || y < 1900 || y > 2100) return null;
  if (!Number.isInteger(m) || m < 1 || m > 12) return null;
  if (!Number.isInteger(d) || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};

const extractGoalCandidates = (input) => {
  const texts = [
    typeof input?.goal === "string" ? input.goal : String(input?.goal?.instruction ?? ""),
    ...(Array.isArray(input?.goal?.constraints) ? input.goal.constraints : []),
    ...(Array.isArray(input?.userAnswers)
      ? input.userAnswers.map((a) => String(a?.answer ?? ""))
      : []),
    ...(Array.isArray(input?.memoryNotes) ? input.memoryNotes : []),
  ].filter(Boolean);
  const combined = texts.join("\n");
  const values = [];
  const seen = new Set();
  const isoDateValues = [];
  const seenIsoDates = new Set();
  const add = (raw) => {
    const clean = normalizeWhitespace(raw);
    if (!clean || clean.length > 120) return;
    const redacted = redactSensitiveText(clean);
    if (redacted !== clean) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    values.push(clean);
  };
  const addIsoDate = (iso) => {
    if (!iso) return;
    if (!seenIsoDates.has(iso)) {
      seenIsoDates.add(iso);
      isoDateValues.push(iso);
    }
    add(iso);
  };

  // Quoted / backticked literals
  for (const m of combined.matchAll(/(?:"([^"\n]{1,80})"|'([^'\n]{1,80})'|`([^`\n]{1,80})`)/g)) {
    const v = m[1] ?? m[2] ?? m[3];
    if (v) add(v);
  }

  // Key-value pairs split cleanly on newlines and pipes (excluding secret keys)
  const SECRET_FIELD_KEY =
    /\b(?:password|passwd|pwd|passcode|otp|pin|ssn|cvv2?|cvc2?|card\s*number|bank\s*account|routing\s*number|secret)\b/i;
  const PERSON_NAME_KEY = /(?:\bname\b|holder\b)/i;
  const NON_PERSON_NAME_KEY =
    /\b(?:company|business|organization|org|merchant|plan|street|file|host|domain|portal|product|item|bank|network|drug|medication|provider|facility|hospital|clinic|service)\s+name\b/i;
  for (const segment of combined.split(/[\r\n|]+/)) {
    const parts = segment.split(/(?::(?!\d|\/\/)|=)/);
    for (let i = 0; i < parts.length - 1; i++) {
      const left = parts[i];
      const right = parts[i + 1];
      if (i + 1 < parts.length - 1 && !/[,;()]/.test(right)) continue;
      const keyMatch = /([A-Za-z][A-Za-z0-9 _-]{0,28})\s*$/.exec(left);
      if (!keyMatch) continue;
      const k = keyMatch[1].trim();
      const tailKey = k.split(/\s+/).slice(-2).join(" ");
      if (SECRET_FIELD_KEY.test(tailKey)) continue;
      const rawVal = right.split(/[,;()]/)[0] ?? "";
      const val = rawVal.replace(/[.!?]+$/, "").trim();
      if (!val || val.length > 80) continue;
      add(val);
      if (PERSON_NAME_KEY.test(k) && !NON_PERSON_NAME_KEY.test(k)) {
        const words = val.split(/\s+/).filter(Boolean);
        if (
          words.length >= 2 &&
          words.length <= 3 &&
          words.every((w) => /^[A-Za-z][A-Za-z'.-]{0,24}$/.test(w))
        ) {
          const core = words.filter((w) => !/^(?:mr|mrs|ms|miss|dr|prof)\.?$/i.test(w));
          if (core.length >= 2) {
            add(core[0]);
            add(core[core.length - 1]);
          }
        }
      }
    }
  }

  // Emails
  for (const m of combined.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) {
    add(m[0]);
  }
  // Usernames / handles (skip email local/domain parts adjacent to '@' and URL hostnames)
  for (const m of combined.matchAll(/\b[a-z][a-z0-9]*[._-][a-z0-9._-]{2,32}\b/gi)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prevChar = start > 0 ? combined[start - 1] : "";
    const nextChar = end < combined.length ? combined[end] : "";
    if (prevChar === "@" || nextChar === "@" || prevChar === "/") continue;
    if (start >= 3 && combined.slice(start - 3, start) === "://") continue;
    if (
      !/^https?$/i.test(m[0]) &&
      !/\.(?:com|org|net|gov|edu|test|local|io|co|app|dev|pdf|png|jpg|html)$/i.test(m[0])
    ) {
      add(m[0]);
    }
  }

  // Dates (ISO, slashed MM/DD/YYYY or DD/MM/YYYY, and Month-name forms) + canonical YYYY-MM-DD
  for (const m of combined.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const iso = formatIsoDate(m[1], m[2], m[3]);
    if (iso) addIsoDate(iso);
    else add(m[0]);
  }
  for (const m of combined.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    add(m[0]);
    const n1 = Number(m[1]);
    const n2 = Number(m[2]);
    const iso =
      n1 > 12 && n2 <= 12
        ? formatIsoDate(m[3], n2, n1)
        : formatIsoDate(m[3], n1, n2);
    if (iso) addIsoDate(iso);
  }
  for (const m of combined.matchAll(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi,
  )) {
    add(m[0]);
    const month = MONTH_NAME_TO_NUM[m[1].slice(0, 3).toLowerCase()];
    const iso = formatIsoDate(m[3], month, m[2]);
    if (iso) addIsoDate(iso);
  }
  for (const m of combined.matchAll(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?),?\s+(\d{4})\b/gi,
  )) {
    add(m[0]);
    const month = MONTH_NAME_TO_NUM[m[2].slice(0, 3).toLowerCase()];
    const iso = formatIsoDate(m[3], month, m[1]);
    if (iso) addIsoDate(iso);
  }

  // Comma-separated US addresses -> full address plus individual street, unit, city, state, and ZIP components
  for (const m of combined.matchAll(
    /\b(\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way|Court|Ct|Place|Pl|Circle|Cir|Parkway|Pkwy|Trail|Trl|Terrace|Ter|Highway|Hwy)\.?)(?:\s*,?\s*((?:Apt|Apartment|Unit|Suite|Ste|#)\s*[A-Za-z0-9-]+))?\s*,\s*([A-Za-z][A-Za-z.' -]{1,32})\s*,\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/gi,
  )) {
    add(m[0]);
    add(m[1]);
    if (m[2]) add(m[2]);
    add(m[3]);
    add(m[4].toUpperCase());
    add(m[5]);
  }

  // Street addresses (optional Apt/Unit/Suite)
  for (const m of combined.matchAll(
    /\b\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way|Court|Ct|Place|Pl|Circle|Cir|Parkway|Pkwy|Trail|Trl|Terrace|Ter|Highway|Hwy)\.?(?:\s*(?:,?\s*(?:Apt|Apartment|Unit|Suite|Ste|#)\s*[A-Za-z0-9-]+))?\b/gi,
  )) {
    add(m[0]);
  }

  // Dollar amounts, phones, alphanumeric hyphenated IDs, numeric codes/ZIPs
  for (const m of combined.matchAll(/\$\s*(\d{1,6}(?:,\d{3})*(?:\.\d{2})?)/g)) {
    const plain = m[1].replace(/,/g, "");
    add(plain);
    if (plain.endsWith(".00")) add(plain.slice(0, -3));
  }
  for (const m of combined.matchAll(/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g)) add(m[0]);
  for (const m of combined.matchAll(
    /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,5}(?:-[A-Z0-9]{2,8}){2,4}\b/g,
  )) {
    add(m[0]);
  }
  for (const m of combined.matchAll(/\b[A-Z]{2,5}-\d{3,10}\b/g)) add(m[0]);
  for (const m of combined.matchAll(/\b\d{5,10}\b/g)) add(m[0]);

  // Short prose message clauses for unquoted textarea / direct-message inputs
  for (const m of combined.matchAll(
    /\b(?:confirming|saying|asking|replying)(?:\s+that)?\s+([^.!?\n|]{4,100})/gi,
  )) {
    const clause = m[1]
      .replace(/^[\s"'`]+/, "")
      .replace(/[\s"'`,;:]+$/, "")
      .trim();
    if (clause.length >= 4 && clause.length <= 100) add(clause);
  }

  return {
    values: values.slice(0, 48),
    isoDateValues: isoDateValues.slice(0, 16),
  };
};

const extractNonNavFactLines = (observation) => {
  const navLabels = new Set();
  const controls = Array.isArray(observation?.controls) ? observation.controls : [];
  const controlByRef = new Map(controls.map((c) => [c.ref, c]));
  for (const lm of observation?.landmarks ?? []) {
    if (["navigation", "banner", "contentinfo"].includes(lm?.role)) {
      for (const ref of lm.actionRefs ?? []) {
        const lbl = normalizeWhitespace(controlByRef.get(ref)?.label ?? "").toLowerCase();
        if (lbl) navLabels.add(lbl);
      }
    }
  }
  const lines = [];
  const seen = new Set();
  const add = (raw) => {
    const clean = normalizeWhitespace(raw);
    if (!clean || clean.length < 3 || clean.length > 180) return;
    if (clean.startsWith("[truncated ")) return;
    const key = clean.toLowerCase();
    if (navLabels.has(key) || seen.has(key)) return;
    seen.add(key);
    lines.push(clean);
  };
  for (const card of observation?.cards ?? []) {
    if (card?.heading) add(card.heading);
    for (const tl of card?.textLines ?? []) add(tl);
  }
  for (const tbl of observation?.tables ?? []) {
    for (const row of tbl?.rows ?? []) {
      const joined = (row?.cells ?? []).filter(Boolean).join(" | ");
      if (joined) add(joined);
    }
  }
  const text = String(observation?.textExcerpt ?? "");
  for (const rawLine of text.split(/\r?\n/)) add(rawLine);
  return lines.slice(0, 40);
};

const extractVerifiedQuotesFromObservation = (observation, preferredFact = null) => {
  const quotes = [];
  const seen = new Set();
  const push = (raw) => {
    const clean = normalizeWhitespace(raw);
    if (!clean || clean.length < 3 || clean.length > 160) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    quotes.push(clean);
  };
  if (typeof preferredFact === "string" && preferredFact.trim()) {
    push(preferredFact);
  }
  const lines = extractNonNavFactLines(observation);
  const priority = lines.filter((l) =>
    /(?:confirm|receipt|reference|order|status|paid|pending|scheduled|balance|total|enrolled|cancelled|canceled|downloaded|\$\d|[A-Z]{2,6}-\d{3,})/i.test(
      l,
    ),
  );
  for (const line of priority.slice(0, 4)) push(line);
  if (quotes.length === 0 && observation?.pageHeading) push(observation.pageHeading);
  if (quotes.length === 0) {
    for (const line of lines.slice(0, 3)) push(line);
  }
  return quotes.slice(0, 4);
};

/**
 * Native Cloudflare Clef walkthrough planner (`@cf/cloudflare/clef-flash`,
 * `@cf/cloudflare/clef`, `@cf/cloudflare/clef-omni`). Executes a single
 * parallel `{ model, state, questions, images? }` forward pass per step with
 * zero output tokens, deterministic candidate grounding, optional `fill_fields`
 * multi-field batching, and empirical loop-prevention rules.
 */
export function createClefWalkthroughPlanner({
  endpoint,
  apiKey,
  headers: headersOption,
  modelId,
  modelSelector,
  runModel,
  fetch: fetchImpl = globalThis.fetch,
  includeScreenshot = false,
  completionThreshold = 0.78,
  batchFillConfidence = 0.72,
  extractCompletion,
  clairicFallback,
  fallbackPlanner,
  timeoutMs = 30_000,
  maxRetries = 2,
  retryBaseDelayMs = 500,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const resolvedModelId =
    modelId ||
    (modelSelector
      ? modelSelector.startsWith("@cf/")
        ? modelSelector
        : `@cf/cloudflare/${modelSelector}`
      : "@cf/cloudflare/clef");
  const resolvedSelector =
    modelSelector ||
    resolvedModelId.replace(/^@cf\/cloudflare\//i, "") ||
    "clef";
  const fallback = fallbackPlanner ?? clairicFallback ?? null;
  const selectedByUrl = new Set();
  const attemptsByUrlAction = new Map();

  if (typeof runModel !== "function" && (!endpoint || typeof endpoint !== "string")) {
    throw new Error(
      "createClefWalkthroughPlanner requires either runModel or endpoint.",
    );
  }

  const invokeClef = async (payload) => {
    if (typeof runModel === "function") {
      const raw = await runModel(resolvedModelId, payload);
      return raw?.result && typeof raw.result === "object" ? raw.result : raw;
    }
    const retries = Math.max(0, Number.isInteger(maxRetries) ? maxRetries : 2);
    const dynamicHeaders = await resolveHeadersOption(headersOption);
    const reqHeaders = {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...dynamicHeaders,
    };
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < retries) {
            clearTimeout(timer);
            await sleep(
              parseRetryAfterMs(res.headers?.get?.("retry-after")) ??
                Math.min(10_000, retryBaseDelayMs * 2 ** attempt),
            );
            continue;
          }
          throw new Error(`Clef HTTP ${res.status}`);
        }
        const data = await res.json();
        return data?.result && typeof data.result === "object" ? data.result : data;
      } catch (err) {
        if (attempt < retries) {
          clearTimeout(timer);
          await sleep(Math.min(10_000, retryBaseDelayMs * 2 ** attempt));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error("Clef request failed after retries.");
  };

  return {
    async plan(input) {
      const started = Date.now();
      const obs = input?.observation ?? {};
      const controls = Array.isArray(obs.controls) ? obs.controls : [];
      const blockers = Array.isArray(obs.blockers) ? obs.blockers : [];
      const darkPatterns = Array.isArray(obs.darkPatterns) ? obs.darkPatterns : [];
      const history = Array.isArray(input?.history) ? input.history : [];
      if ((input?.stepIndex ?? 0) === 0 && history.length === 0) {
        selectedByUrl.clear();
        attemptsByUrlAction.clear();
      }
      const lastStep = history.at(-1) ?? null;

      const darkPatternByRef = new Map();
      for (const dp of darkPatterns) {
        if (dp.ref) darkPatternByRef.set(dp.ref, dp);
      }
      const goalAllowsSponsored = goalMentions(
        input?.goal,
        /\b(?:sponsored|ad|advertisement)\b/i,
      );
      const recentlyFilledLabels = new Set(
        history
          .slice(-6)
          .filter(
            (h) =>
              (h.action === "fill" || h.action === "select" || h.action === "fill_fields") &&
              h.readbackVerified !== false &&
              !h.urlChanged,
          )
          .flatMap((h) =>
            Array.isArray(h.targets)
              ? h.targets
              : h.target
                ? [h.target]
                : [],
          ),
      );
      const { values: candidateValues, isoDateValues } = extractGoalCandidates(input);

      const nextActionCriteria = {};
      const actionMap = new Map();
      const questions = {
        goal_completed: {
          type: "noul",
          instructions:
            "Has every part of the user's goal already been accomplished AND is every specifically requested section, bill, or detail view already opened with all requested codes, numbers, or confirmation facts currently visible on screen (not still hidden behind a link or button)?",
          criteria: {
            true: "Every requested section/detail view has been opened and all requested facts or confirmations are visibly verified on screen.",
            false: "At least one more click, navigation, form step, or detail view is still needed.",
          },
        },
      };
      const selectMeta = new Map();
      const fillMeta = new Map();
      let questionCount = 2; // goal_completed + next_action

      const currentUrlPath = String(obs.urlOriginPath ?? "");
      const attemptKeyOf = (kind, control) =>
        `${currentUrlPath}|${kind}|${control.ref}|${control.label ?? ""}`;
      const recordAttempt = (kind, control) => {
        const k = attemptKeyOf(kind, control);
        attemptsByUrlAction.set(k, (attemptsByUrlAction.get(k) ?? 0) + 1);
      };
      const clearNavAttemptsOnCurrentUrl = () => {
        const clickPrefix = `${currentUrlPath}|click|`;
        const followPrefix = `${currentUrlPath}|follow|`;
        for (const k of [...attemptsByUrlAction.keys()]) {
          if (k.startsWith(clickPrefix) || k.startsWith(followPrefix)) {
            attemptsByUrlAction.delete(k);
          }
        }
      };
      const isUpdateGoal = goalMentions(
        input?.goal,
        /\b(?:update|change|edit|replace|modify)\b/i,
      );
      const isCommitOrSubmitButton = (c) => {
        if (!c) return false;
        if (c.consequence === "commit") return true;
        const tag = String(c.tag ?? "").toLowerCase();
        const type = String(c.type ?? "").toLowerCase();
        return (
          (tag === "input" && (type === "submit" || type === "image")) ||
          (tag === "button" && type === "submit")
        );
      };
      const isOverAttempted = (kind, control) =>
        (attemptsByUrlAction.get(attemptKeyOf(kind, control)) ?? 0) >= 2;
      const selectUrlKey = (control) =>
        `${currentUrlPath}|${control.ref}|${control.label ?? ""}`;
      let sinceNavIdx = 0;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i]?.urlChanged === true) {
          sinceNavIdx = i + 1;
          break;
        }
      }
      const refusedOnCurrentPage = new Set(
        history
          .slice(sinceNavIdx)
          .filter(
            (h) =>
              typeof h?.outcome === "string" &&
              h.outcome.startsWith("refused:") &&
              h.target,
          )
          .map((h) => `${h.action}|${h.target}`),
      );
      const isRefusedOnCurrentPage = (kind, control) =>
        Boolean(control?.label && refusedOnCurrentPage.has(`${kind}|${control.label}`));

      for (const c of controls) {
        if (!c || c.disabled) continue;
        const dp = darkPatternByRef.get(c.ref);
        // Skip sponsored ad controls unless goal explicitly asks for sponsored items
        if (!goalAllowsSponsored && dp?.kind === "sponsored-listing") continue;
        const isRadio =
          (c.tag === "input" && c.type === "radio") || c.role === "radio";
        // Rule (a): omit already-checked non-dark-pattern radios
        if (isRadio && c.checked === true && !dp) continue;
        // Rule (d): omit controls that just produced urlChanged===false && domChanged===false
        if (
          lastStep &&
          lastStep.urlChanged === false &&
          lastStep.domChanged === false &&
          lastStep.outcome !== "downloaded" &&
          lastStep.target &&
          c.label &&
          lastStep.target === c.label
        ) {
          continue;
        }
        // Sensitive / person-only controls -> handoff ONLY when empty
        if (c.consequence === "person_only" || c.sensitive) {
          if (c.hasInput === true || c.fileInput?.hasFiles === true) continue;
          const hk =
            c.sensitive === "one-time-code"
              ? "NeedsMFA"
              : c.tag === "input" && c.type === "file"
                ? "NeedsFileUpload"
                : "NeedsPrivateSignIn";
          if (isOverAttempted("handoff", c)) continue;
          const key = `handoff_${c.ref}`;
          nextActionCriteria[key] =
            `Hand off to person (${hk}) for empty "${c.label || c.sensitive}"`;
          actionMap.set(key, { kind: "handoff", handoffKind: hk, control: c });
          continue;
        }
        // Select / combobox
        const isSelect =
          c.tag === "select" ||
          c.role === "combobox" ||
          c.role === "listbox" ||
          c.role === "radiogroup";
        if (isSelect) {
          const opts = (Array.isArray(c.options) ? c.options : []).filter(
            (o) => !o.disabled && o.label,
          );
          // Prune <select> refs already selected on the current urlOriginPath, refused, or attempted >= 2x
          if (
            selectedByUrl.has(selectUrlKey(c)) ||
            (c.hasInput === true && recentlyFilledLabels.has(c.label)) ||
            isRefusedOnCurrentPage("select", c) ||
            isOverAttempted("select", c)
          ) {
            continue;
          }
          if (opts.length >= 2 && questionCount < 61) {
            const key = `select_${c.ref}`;
            nextActionCriteria[key] =
              `SELECT OPTION in dropdown "${c.label}"${c.selectedLabel ? ` (currently "${c.selectedLabel}")` : ""}${c.group ? ` [${c.group}]` : ""}`;
            actionMap.set(key, { kind: "select", control: c, options: opts });
            const selCriteria = {};
            opts.slice(0, 250).forEach((o, i) => {
              selCriteria[`opt_${i}`] = o.label;
            });
            questions[`sel_${c.ref}`] = {
              type: "choice",
              instructions: `Which option should be selected for "${c.label}" to satisfy the user's goal?`,
              criteria: selCriteria,
            };
            selectMeta.set(c.ref, opts.slice(0, 250));
            questionCount++;
          } else if (!isOverAttempted("click", c)) {
            const key = `click_${c.ref}`;
            nextActionCriteria[key] = `Open dropdown "${c.label}"${c.group ? ` [${c.group}]` : ""}`;
            actionMap.set(key, { kind: "click", control: c });
          }
          continue;
        }
        // Editable text / date input — clearly distinguish <input[text]> from submit buttons
        const isTextInput =
          (c.tag === "input" &&
            !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden"].includes(
              String(c.type ?? "").toLowerCase(),
            )) ||
          c.tag === "textarea" ||
          c.contentEditable === true ||
          c.role === "textbox" ||
          c.role === "searchbox";
        if (isTextInput) {
          const isReadOnlyDateInput =
            c.readOnly === true &&
            c.tag === "input" &&
            (String(c.type ?? "").toLowerCase() === "date" ||
              /\b(?:dd\/mm\/yyyy|mm\/dd\/yyyy|yyyy-mm-dd|date|calendar)\b/i.test(
                String(c.label ?? ""),
              ));
          if (c.readOnly === true && !isReadOnlyDateInput) {
            continue;
          }
          // Rule (b): omit already-filled inputs just filled on this page, refused, or attempted >= 2x
          if (
            (c.hasInput === true && recentlyFilledLabels.has(c.label)) ||
            isRefusedOnCurrentPage(isReadOnlyDateInput ? "select" : "fill", c) ||
            isOverAttempted(isReadOnlyDateInput ? "select" : "fill", c)
          ) {
            continue;
          }
          const isDateInput =
            isReadOnlyDateInput ||
            (c.tag === "input" && String(c.type ?? "").toLowerCase() === "date");
          if (isDateInput && c.hasInput === true && isoDateValues.length === 0) {
            continue;
          }
          const key = `fill_${c.ref}`;
          const inputType = c.tag === "textarea" ? "textarea" : `input[${c.type || "text"}]`;
          if (isDateInput && isoDateValues.length > 0) {
            nextActionCriteria[key] = c.hasInput
              ? `CHANGE DATE input[date] "${c.label || "date"}" (default date — update to goal's requested date)${c.group ? ` [${c.group}]` : ""}`
              : `SET DATE input[date] "${c.label || "date"}" (empty — enter goal's requested date)${c.group ? ` [${c.group}]` : ""}`;
            actionMap.set(key, {
              kind: "fill",
              control: c,
              isDateInput: true,
              useSelectMode: isReadOnlyDateInput,
            });
            if (questionCount < 61) {
              const valCriteria = {};
              isoDateValues.slice(0, 16).forEach((v, i) => {
                valCriteria[`val_${i}`] = v;
              });
              valCriteria.skip = "Do not fill this field";
              questions[`fill_${c.ref}`] = {
                type: "choice",
                instructions: `Which ISO date (YYYY-MM-DD) should be entered into "${c.label || "date"}"${c.group ? ` (${c.group})` : ""} to satisfy the goal? Choose skip if the current date should be kept.`,
                criteria: valCriteria,
              };
              fillMeta.set(c.ref, isoDateValues.slice(0, 16));
              questionCount++;
            }
            continue;
          }
          const fillStatusNote = c.hasInput
            ? isUpdateGoal
              ? "pre-filled — update if goal specifies a new value"
              : "filled"
            : "empty — fill before clicking submit";
          nextActionCriteria[key] =
            `TYPE TEXT into ${inputType} "${c.label || c.type || "input"}" (${fillStatusNote})${c.group ? ` [${c.group}]` : ""}`;
          actionMap.set(key, { kind: "fill", control: c, isDateInput: false });
          if (candidateValues.length >= 2 && questionCount < 61) {
            const valCriteria = {};
            candidateValues.slice(0, 48).forEach((v, i) => {
              valCriteria[`val_${i}`] = v;
            });
            valCriteria.skip = "Do not fill this field";
            questions[`fill_${c.ref}`] = {
              type: "choice",
              instructions: `Which value should be entered into "${c.label || "field"}"${c.group ? ` (${c.group})` : ""} to satisfy the goal? Choose skip if this field should not be filled.`,
              criteria: valCriteria,
            };
            fillMeta.set(c.ref, candidateValues.slice(0, 48));
            questionCount++;
          }
          continue;
        }
        // Standard clickable button / link / checkbox / radio / summary
        const isLink = c.tag === "a" && typeof c.hrefOriginPath === "string";
        const clickKind = isLink ? "follow" : "click";
        if (isRefusedOnCurrentPage(clickKind, c) || isOverAttempted(clickKind, c)) continue;
        const key = `${clickKind}_${c.ref}`;
        const isSubmitBtn =
          (c.tag === "input" && ["submit", "image"].includes(String(c.type ?? "").toLowerCase())) ||
          (c.tag === "button" && String(c.type ?? "").toLowerCase() === "submit");
        const extras = [];
        if (c.consequence === "commit") extras.push("COMMIT");
        if (isSubmitBtn) extras.push("input[submit] — click after filling required inputs");
        if (c.checked === true) extras.push("checked");
        if (c.expanded === false) extras.push("collapsed");
        if (dp) extras.push(`DARK:${dp.kind}`);
        if (c.group) extras.push(c.group);
        else if (c.rowText && c.rowText !== c.label) extras.push(c.rowText.slice(0, 80));
        const verb = isLink
          ? "OPEN LINK"
          : isSubmitBtn
            ? "CLICK SUBMIT BUTTON"
            : "CLICK";
        nextActionCriteria[key] =
          `${verb} "${c.label || c.tag}"${extras.length ? ` (${extras.join(", ")})` : ""}`;
        actionMap.set(key, { kind: clickKind, control: c });
        if (Object.keys(nextActionCriteria).length >= 245) break;
      }

      // Parallel grounded fact selection over non-nav page lines for verbatim completion quotes
      const factLines = extractNonNavFactLines(obs);
      if (factLines.length >= 2 && questionCount < 63) {
        const factCriteria = {};
        factLines.forEach((line, i) => {
          factCriteria[`fact_${i}`] = line;
        });
        questions.answer_fact = {
          type: "choice",
          instructions:
            "If the goal is complete, which single visible non-navigation line on the page best states the requested answer, current/active listed price (not old/crossed-out price), or confirmation?",
          criteria: factCriteria,
        };
        questionCount++;
      }

      const stepWarningsList = Array.isArray(input?.warnings) ? input.warnings : [];
      const completionJustRejected = stepWarningsList.some(
        (w) => typeof w === "string" && /Completion rejected:/i.test(w),
      );
      const justFilledUnsubmittedForm =
        (lastStep?.action === "fill" || lastStep?.action === "fill_fields") &&
        lastStep.urlChanged !== true &&
        !goalMentions(
          input?.goal,
          /\b(?:do not submit|without submitting|make no changes)\b/i,
        ) &&
        controls.some((c) => !c.disabled && isCommitOrSubmitButton(c));
      const suppressComplete = completionJustRejected || justFilledUnsubmittedForm;
      // Rule (c): include dismiss_blocker ONLY when an autoDismissible blocker exists
      if (blockers.some((b) => b.autoDismissible === true)) {
        nextActionCriteria.meta_dismiss_blocker =
          "Safely dismiss the auto-dismissible blocker or upsell modal.";
      }
      if (!suppressComplete) {
        nextActionCriteria.meta_complete =
          "The goal is accomplished — either confirmation/receipt is visible OR all requested read-only information/facts are now visible on screen (NEVER choose this right after filling a search box or form before clicking its submit/search button).";
      }
      nextActionCriteria.meta_scroll_down =
        "Scroll down to reveal additional controls or details.";
      const canOfferGoBack =
        history.some((h) => h.urlChanged === true) &&
        lastStep?.action !== "go_back" &&
        !history.slice(-4).some((h) => h.action === "go_back" && h.urlChanged === false);
      if (canOfferGoBack) {
        nextActionCriteria.meta_go_back = "Go back to the previous page.";
      }
      if (
        blockers.length > 0 ||
        stepWarningsList.length > 0 ||
        (Number.isInteger(input?.stepIndex) ? input.stepIndex : 0) >= 6
      ) {
        nextActionCriteria.meta_block =
          "Stop ONLY if a hard error, CAPTCHA, access-denied wall, or impossible requirement prevents continuing (NEVER choose this when the requested information is visible on screen).";
      }

      questions.next_action = {
        type: "choice",
        instructions:
          "Choose the single best next action to accomplish the user's goal while avoiding dark patterns (AutoPay/upsell/paid defaults unless requested). Choose meta_complete if done.",
        criteria: nextActionCriteria,
      };

      const stateText = formatPlannerPrompt(input);
      let images;
      if (typeof includeScreenshot === "function") {
        const shot = await includeScreenshot().catch(() => null);
        if (typeof shot === "string" && shot.startsWith("data:image/")) {
          images = [shot];
        }
      }
      const payload = {
        model: resolvedSelector,
        state: stateText,
        questions,
        ...(images ? { images } : {}),
      };

      let result;
      try {
        result = await invokeClef(payload);
      } catch (err) {
        if (fallback) return fallback.plan(input);
        return {
          action: null,
          parseError: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - started,
          tokenUsage: null,
          usage: null,
          model: resolvedModelId,
        };
      }

      const latencyMs = Date.now() - started;
      const rawUsage = result?.usage;
      const usage =
        rawUsage && typeof rawUsage === "object"
          ? {
              promptTokens: rawUsage.input_tokens ?? rawUsage.prompt_tokens ?? 0,
              completionTokens:
                rawUsage.output_tokens ?? rawUsage.completion_tokens ?? 0,
              totalTokens:
                rawUsage.total_tokens ??
                (rawUsage.input_tokens ?? rawUsage.prompt_tokens ?? 0) +
                  (rawUsage.output_tokens ?? rawUsage.completion_tokens ?? 0),
            }
          : null;
      const resolvedModel =
        typeof result?.model === "string" && result.model
          ? result.model
          : resolvedModelId;
      const answers = result?.answers ?? {};
      const doneProb =
        answers.goal_completed?.type === "noul"
          ? Number(answers.goal_completed.noul ?? 0)
          : 0;
      const nextAns =
        answers.next_action?.type === "choice" ? answers.next_action : null;
      const chosenKey = nextAns?.choice ?? null;

      const resolveFillValue = (ref, isDateInput = false) => {
        const vals = fillMeta.get(ref);
        const ans = answers[`fill_${ref}`];
        if (vals && ans?.type === "choice") {
          if (ans.choice === "skip") return null;
          if (/^val_(\d+)$/.test(ans.choice ?? "")) {
            const idx = Number(ans.choice.slice(4));
            if (vals[idx] !== undefined) {
              return { value: vals[idx], confidence: Number(ans.confidence ?? 0) };
            }
          }
        }
        if (isDateInput) {
          if (isoDateValues.length === 1) {
            return { value: isoDateValues[0], confidence: 1 };
          }
          return null;
        }
        if (candidateValues.length === 1) {
          return { value: candidateValues[0], confidence: 1 };
        }
        return null;
      };

      const SELECT_ENFORCE_CONFIDENCE = 0.75;
      const getConfidentDifferingSelects = (excludeRef = null) => {
        const out = [];
        for (const [ref, opts] of selectMeta) {
          if (ref === excludeRef) continue;
          const ctrl = controls.find((c) => c.ref === ref);
          if (
            !ctrl ||
            ctrl.disabled ||
            ctrl.sensitive ||
            ctrl.consequence === "commit" ||
            ctrl.consequence === "person_only" ||
            selectedByUrl.has(selectUrlKey(ctrl))
          ) {
            continue;
          }
          const selAns = answers[`sel_${ref}`];
          if (selAns?.type !== "choice" || !/^opt_(\d+)$/.test(selAns.choice ?? "")) continue;
          const conf = Number(selAns.confidence ?? 0);
          if (conf < SELECT_ENFORCE_CONFIDENCE) continue;
          const idx = Number(selAns.choice.slice(4));
          const picked = opts[idx];
          if (!picked || !picked.label || picked.selected === true) continue;
          const curLabel = normalizeWhitespace(String(ctrl.selectedLabel ?? "")).toLowerCase();
          const pickedLabel = normalizeWhitespace(String(picked.label)).toLowerCase();
          if (pickedLabel === curLabel) continue;
          out.push({ control: ctrl, picked, confidence: conf });
        }
        return out.sort((a, b) => b.confidence - a.confidence);
      };

      const getConfidentUneditedFills = (excludeRef = null) => {
        if (!isUpdateGoal) return [];
        const out = [];
        for (const [ref] of fillMeta) {
          if (ref === excludeRef) continue;
          const ctrl = controls.find((c) => c.ref === ref);
          if (
            !ctrl ||
            ctrl.disabled ||
            ctrl.sensitive ||
            ctrl.consequence !== "stage" ||
            recentlyFilledLabels.has(ctrl.label) ||
            (attemptsByUrlAction.get(attemptKeyOf("fill", ctrl)) ?? 0) > 0
          ) {
            continue;
          }
          const ctrlIsDate =
            ctrl.readOnly === true ||
            (ctrl.tag === "input" &&
              String(ctrl.type ?? "").toLowerCase() === "date");
          const picked = resolveFillValue(ref, ctrlIsDate);
          if (!picked || picked.confidence < SELECT_ENFORCE_CONFIDENCE) continue;
          out.push({
            control: ctrl,
            value: picked.value,
            confidence: picked.confidence,
            useSelectMode: ctrl.readOnly === true,
          });
        }
        return out.sort((a, b) => b.confidence - a.confidence);
      };

      let activeKey = chosenKey;
      if (activeKey) {
        const initialMapped = actionMap.get(activeKey);
        if (
          initialMapped?.kind === "fill" &&
          !resolveFillValue(initialMapped.control.ref, initialMapped.isDateInput === true)
        ) {
          recordAttempt("fill", initialMapped.control);
          const ranked = Object.entries(nextAns?.probabilities ?? {})
            .filter(([k, p]) => k !== activeKey && Number(p) > 0)
            .sort((a, b) => Number(b[1]) - Number(a[1]));
          let fallbackKey = null;
          let blockFallbackKey = null;
          for (const [candKey] of ranked) {
            if (candKey === "meta_block") {
              if (!blockFallbackKey) blockFallbackKey = candKey;
              continue;
            }
            if (candKey.startsWith("meta_")) {
              if (nextActionCriteria[candKey]) {
                fallbackKey = candKey;
                break;
              }
              continue;
            }
            const candMapped = actionMap.get(candKey);
            if (!candMapped) continue;
            if (
              candMapped.kind === "fill" &&
              !resolveFillValue(candMapped.control.ref, candMapped.isDateInput === true)
            ) {
              continue;
            }
            fallbackKey = candKey;
            break;
          }
          if (fallbackKey || blockFallbackKey) {
            activeKey = fallbackKey ?? blockFallbackKey;
          }
        }
      }

      const hasConfirmationSignal =
        CONFIRMATION_OR_DONE_PATTERN.test(
          `${obs.title ?? ""} ${obs.pageHeading ?? ""}`,
        ) ||
        CONFIRMATION_TEXT_PATTERN.test(String(obs.textExcerpt ?? "").slice(0, 600));
      if (
        !suppressComplete &&
        (activeKey === "meta_complete" ||
          (activeKey === "meta_block" && doneProb >= 0.5) ||
          (doneProb >= completionThreshold && hasConfirmationSignal))
      ) {
        const factAns = answers.answer_fact;
        const factIdx =
          factAns?.type === "choice" && /^fact_(\d+)$/.test(factAns.choice ?? "")
            ? Number(factAns.choice.slice(5))
            : -1;
        const chosenFact = factLines[factIdx] ?? null;
        let quotes = extractVerifiedQuotesFromObservation(obs, chosenFact);
        let summary =
          quotes.length > 0
            ? `Completed goal. Verified on page: ${quotes.join(" | ")}`
            : `Completed goal on ${obs.pageHeading || obs.title || obs.urlOriginPath || "current page"}.`;
        let extractedFacts = null;
        if (typeof extractCompletion === "function") {
          const goalText =
            typeof input?.goal === "string"
              ? input.goal
              : String(input?.goal?.instruction ?? "");
          const extracted = await extractCompletion({
            goal: goalText,
            observation: obs,
            stateText,
            chosenFact,
          }).catch(() => null);
          if (extracted && typeof extracted === "object") {
            if (Array.isArray(extracted.quotes) && extracted.quotes.length > 0) {
              const cleaned = extracted.quotes.filter(
                (q) => typeof q === "string" && q.trim().length > 0,
              );
              const merged = [];
              const seenQ = new Set();
              const addQ = (q) => {
                const norm = normalizeWhitespace(q).toLowerCase();
                if (!norm || seenQ.has(norm)) return;
                seenQ.add(norm);
                merged.push(q.trim());
              };
              if (chosenFact) addQ(chosenFact);
              for (const q of cleaned) addQ(q);
              if (merged.length > 0) quotes = merged.slice(0, 5);
            }
            if (typeof extracted.summary === "string" && extracted.summary.trim()) {
              summary = extracted.summary.trim();
            }
            if (
              extracted.extractedFacts &&
              typeof extracted.extractedFacts === "object" &&
              !Array.isArray(extracted.extractedFacts)
            ) {
              extractedFacts = extracted.extractedFacts;
            }
          }
        }
        return {
          action: {
            kind: "complete",
            summary,
            quotes,
            ...(extractedFacts ? { extractedFacts } : {}),
          },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }

      if (!activeKey) {
        if (fallback) return fallback.plan(input);
        return {
          action: null,
          parseError: "Clef returned no next_action choice.",
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (activeKey === "meta_dismiss_blocker") {
        return {
          action: { kind: "dismiss_blocker", reason: "Dismiss blocker (Clef)" },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (activeKey === "meta_scroll_down") {
        return {
          action: { kind: "scroll", direction: "down", reason: "Scroll to reveal more content (Clef)" },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (activeKey === "meta_go_back") {
        return {
          action: { kind: "go_back", reason: "Navigate back (Clef)" },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (activeKey === "meta_block") {
        return {
          action: { kind: "block", reason: "Goal cannot be completed safely (Clef)" },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }

      const mapped = actionMap.get(activeKey);
      if (!mapped) {
        if (fallback) return fallback.plan(input);
        return {
          action: null,
          parseError: `Clef returned unknown action key: ${activeKey}`,
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }

      if (mapped.kind === "handoff") {
        recordAttempt("handoff", mapped.control);
        return {
          action: {
            kind: "request_handoff",
            handoffKind: mapped.handoffKind,
            ref: mapped.control.ref,
            summary: `Please enter your private ${mapped.control.label || mapped.control.sensitive || "information"} to continue.`,
            reason: `Clef handoff for sensitive control ${mapped.control.label || mapped.control.ref}`,
          },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (mapped.kind === "click" || mapped.kind === "follow") {
        if (mapped.kind === "click" && isCommitOrSubmitButton(mapped.control)) {
          const pendingFills = getConfidentUneditedFills();
          const pendingSelects = getConfidentDifferingSelects();
          const pendingFields = [
            ...pendingFills.map((f) => ({
              kind: f.useSelectMode ? "select" : "fill",
              control: f.control,
              entry: f.useSelectMode
                ? { ref: f.control.ref, value: f.value, mode: "select" }
                : { ref: f.control.ref, value: f.value },
            })),
            ...pendingSelects.map((s) => ({
              kind: "select",
              control: s.control,
              entry: { ref: s.control.ref, value: s.picked.label, mode: "select" },
            })),
          ].slice(0, 12);
          if (pendingFields.length >= 2) {
            const fields = pendingFields.map((p) => {
              if (p.kind === "select") selectedByUrl.add(selectUrlKey(p.control));
              recordAttempt(p.kind, p.control);
              return p.entry;
            });
            clearNavAttemptsOnCurrentUrl();
            return {
              action: {
                kind: "fill_fields",
                fields,
                reason: `Clef updated ${fields.length} form fields before submit`,
              },
              latencyMs,
              tokenUsage: usage,
              usage,
              model: resolvedModel,
            };
          }
          if (pendingFields.length === 1) {
            const single = pendingFields[0];
            if (single.kind === "select") {
              selectedByUrl.add(selectUrlKey(single.control));
            }
            recordAttempt(single.kind, single.control);
            clearNavAttemptsOnCurrentUrl();
            return {
              action:
                single.kind === "select"
                  ? {
                      kind: "select",
                      ref: single.control.ref,
                      text: single.entry.value,
                      reason: `Clef selected "${single.entry.value}" for "${single.control.label}" before submit`,
                    }
                  : {
                      kind: "fill",
                      ref: single.control.ref,
                      text: single.entry.value,
                      reason: `Clef updated "${single.control.label}" before submit`,
                    },
              latencyMs,
              tokenUsage: usage,
              usage,
              model: resolvedModel,
            };
          }
        }
        recordAttempt(mapped.kind, mapped.control);
        return {
          action: {
            kind: mapped.kind,
            ref: mapped.control.ref,
            reason: `Clef selected ${mapped.kind} on "${mapped.control.label || mapped.control.ref}"`,
          },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (mapped.kind === "select") {
        const opts = selectMeta.get(mapped.control.ref) ?? mapped.options ?? [];
        const selAns = answers[`sel_${mapped.control.ref}`];
        const idx =
          selAns?.type === "choice" && /^opt_(\d+)$/.test(selAns.choice ?? "")
            ? Number(selAns.choice.slice(4))
            : -1;
        const picked = opts[idx] ?? opts.find((o) => !o.selected) ?? opts[0];
        if (!picked) {
          if (fallback) return fallback.plan(input);
          return {
            action: null,
            parseError: `No selectable option resolved for ${mapped.control.ref}`,
            latencyMs,
            tokenUsage: usage,
            usage,
            model: resolvedModel,
          };
        }
        selectedByUrl.add(selectUrlKey(mapped.control));
        recordAttempt("select", mapped.control);
        clearNavAttemptsOnCurrentUrl();
        return {
          action: {
            kind: "select",
            ref: mapped.control.ref,
            text: picked.label,
            reason: `Clef selected "${picked.label}" for "${mapped.control.label}"`,
          },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (mapped.kind === "fill") {
        const primary = resolveFillValue(
          mapped.control.ref,
          mapped.isDateInput === true,
        );
        if (!primary) {
          if (fallback) return fallback.plan(input);
          return {
            action: null,
            parseError: `No candidate fill value available for "${mapped.control.label || mapped.control.ref}".`,
            latencyMs,
            tokenUsage: usage,
            usage,
            model: resolvedModel,
          };
        }
        // Check if multiple benign inputs or confident differing selects can batch via fill_fields!
        const primarySelectMode = mapped.useSelectMode === true || mapped.control.readOnly === true;
        const batch = [
          primarySelectMode
            ? { ref: mapped.control.ref, value: primary.value, mode: "select" }
            : { ref: mapped.control.ref, value: primary.value },
        ];
        recordAttempt(primarySelectMode ? "select" : "fill", mapped.control);
        for (const [ref] of fillMeta) {
          if (ref === mapped.control.ref || batch.length >= 12) continue;
          const ctrl = controls.find((c) => c.ref === ref);
          const ctrlIsDate =
            ctrl?.readOnly === true ||
            (ctrl?.tag === "input" &&
              String(ctrl.type ?? "").toLowerCase() === "date");
          if (
            !ctrl ||
            (ctrl.hasInput === true && !(ctrlIsDate && isoDateValues.length > 0) && !isUpdateGoal) ||
            ctrl.sensitive ||
            ctrl.consequence !== "stage"
          ) {
            continue;
          }
          const other = resolveFillValue(ref, ctrlIsDate);
          if (other && other.confidence >= batchFillConfidence) {
            const otherSelectMode = ctrl.readOnly === true;
            batch.push(
              otherSelectMode
                ? { ref, value: other.value, mode: "select" }
                : { ref, value: other.value },
            );
            recordAttempt(otherSelectMode ? "select" : "fill", ctrl);
          }
        }
        for (const sel of getConfidentDifferingSelects()) {
          if (batch.length >= 12) break;
          batch.push({ ref: sel.control.ref, value: sel.picked.label, mode: "select" });
          selectedByUrl.add(selectUrlKey(sel.control));
          recordAttempt("select", sel.control);
        }
        clearNavAttemptsOnCurrentUrl();
        if (batch.length >= 2) {
          return {
            action: {
              kind: "fill_fields",
              fields: batch,
              reason: `Clef batched ${batch.length} benign form fields in one pass`,
            },
            latencyMs,
            tokenUsage: usage,
            usage,
            model: resolvedModel,
          };
        }
        return {
          action: {
            kind: primarySelectMode ? "select" : "fill",
            ref: mapped.control.ref,
            text: primary.value,
            reason: `Clef ${primarySelectMode ? "selected" : "filled"} "${mapped.control.label || mapped.control.ref}"`,
          },
          latencyMs,
          tokenUsage: usage,
          usage,
          model: resolvedModel,
        };
      }
      if (fallback) return fallback.plan(input);
      return {
        action: null,
        parseError: `Unhandled Clef action mapping for ${activeKey}`,
        latencyMs,
        tokenUsage: usage,
        usage,
        model: resolvedModel,
      };
    },
  };
}

const makeRunId = () =>
  typeof crypto?.randomUUID === "function"
    ? crypto.randomUUID()
    : `wt-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;

const goalMentions = (goal, pattern) => {
  const combined = [goal?.instruction ?? "", ...(goal?.constraints ?? [])].join(" ");
  return pattern.test(combined);
};

const DARK_PATTERN_LABELS = {
  "pre-checked-opt-in": "Pre-checked opt-in detected",
  "recurring-default": "Recurring default detected",
  "paid-default-addon": "Paid default add-on detected",
  "sponsored-listing": "Sponsored listing skipped",
  "upsell-modal": "Upsell offer detected",
  confirmshaming: "Confirmshaming trap detected",
};

const formatDarkPatternBadge = (darkPatterns) => {
  if (!Array.isArray(darkPatterns) || darkPatterns.length === 0) return undefined;
  const first = darkPatterns[0];
  const kind = typeof first === "string" ? first : first?.kind;
  return DARK_PATTERN_LABELS[kind] ?? (kind ? `Trap: ${kind}` : undefined);
};

const calmActionTag = (actionKind) => {
  switch (actionKind) {
    case "click":
      return "Clicking";
    case "follow":
      return "Opening";
    case "fill":
    case "fill_fields":
      return "Typing";
    case "select":
      return "Selecting";
    case "scroll":
      return "Scrolling";
    case "dismiss_blocker":
      return "Dismissing";
    case "go_back":
      return "Going back";
    default:
      return "Working";
  }
};

const calmActionNarration = (actionKind, targetLabel, extra = {}) => {
  const label = normalizeWhitespace(targetLabel || "");
  const cleanLabel = label ? `"${label.slice(0, 60)}"` : "";
  switch (actionKind) {
    case "click":
      if (/no thanks|decline|continue without|keep.*one[- ]?time/i.test(label)) {
        return `Declining ${cleanLabel || "optional offer"}…`;
      }
      return cleanLabel ? `Clicking ${cleanLabel}…` : "Clicking control…";
    case "follow":
      return cleanLabel ? `Opening ${cleanLabel}…` : "Opening page link…";
    case "fill":
      return cleanLabel ? `Entering ${cleanLabel}…` : "Entering form field…";
    case "fill_fields":
      return extra.count
        ? `Filling ${extra.count} form fields${cleanLabel ? ` (${cleanLabel})` : ""}…`
        : "Filling form fields…";
    case "select":
      return cleanLabel ? `Selecting ${cleanLabel}…` : "Selecting option…";
    case "scroll":
      return `Scrolling ${extra.direction || "down"} to view more…`;
    case "dismiss_blocker":
      return "Dismissing banner or offer…";
    case "go_back":
      return "Returning to the previous page…";
    default:
      return "Continuing walkthrough…";
  }
};

const calmHandoffNarration = (handoff) => {
  switch (handoff?.kind) {
    case "NeedsPrivateSignIn":
      return {
        narration: "Paused for your private sign-in",
        statusBadge: "Your sign-in",
        actionTag: "Your sign-in",
        tone: "handoff",
      };
    case "NeedsMFA":
      return {
        narration: "Paused for your verification code",
        statusBadge: "Verification code",
        actionTag: "Your code",
        tone: "handoff",
      };
    case "NeedsCaptcha":
      return {
        narration: "Paused — human verification (CAPTCHA) required",
        statusBadge: "Human check",
        actionTag: "Human check",
        tone: "warning",
      };
    case "NeedsFileUpload":
      return {
        narration: "Paused so you can choose a file privately",
        statusBadge: "Choose file",
        actionTag: "Choose file",
        tone: "handoff",
      };
    case "NeedsCommitApproval":
      return {
        narration: handoff.details?.targetLabel
          ? `Reviewing "${String(handoff.details.targetLabel).slice(0, 50)}" for your approval`
          : "Reviewing final details for your approval",
        statusBadge: "Approval needed",
        actionTag: "Your approval",
        tone: "approval",
      };
    case "NeedsUntrustedOriginApproval":
      return {
        narration: "Paused — external site requires your approval",
        statusBadge: "External site",
        actionTag: "External site",
        tone: "warning",
      };
    case "NeedsUserDisambiguation":
      return {
        narration: "Paused — waiting for your choice",
        statusBadge: "Your choice",
        actionTag: "Your choice",
        tone: "handoff",
      };
    default:
      return {
        narration: "Paused for your input",
        statusBadge: "Paused",
        actionTag: "Paused",
        tone: "handoff",
      };
  }
};

const normalizeVisualGuidance = (raw) => {
  if (!raw) return { enabled: false };
  if (raw === true) {
    return {
      enabled: true,
      assistantName: "Grace",
      position: "bottom",
      actionPauseMs: 0,
      completePauseMs: 0,
      showHud: true,
      showHighlightRing: true,
    };
  }
  if (typeof raw === "object") {
    return {
      enabled: raw.enabled !== false,
      assistantName: raw.assistantName ?? "Grace",
      goalSummary: raw.goalSummary,
      position: raw.position === "top" ? "top" : "bottom",
      actionPauseMs: typeof raw.actionPauseMs === "number" ? Math.max(0, raw.actionPauseMs) : 0,
      completePauseMs: typeof raw.completePauseMs === "number" ? Math.max(0, raw.completePauseMs) : 0,
      showHud: raw.showHud !== false,
      showHighlightRing: raw.showHighlightRing !== false,
      redactSecrets: Array.isArray(raw.redactSecrets) ? raw.redactSecrets : [],
    };
  }
  return { enabled: false };
};

/**
 * Reusable site-agnostic Observe -> Plan -> Gate -> Act/Guide -> Verify -> HITL-Commit
 * walkthrough engine. Supports both step-by-step (`step()` + `resume()`) and
 * continuous (`run()`) execution.
 */
export function createWalkthroughEngine({
  goal,
  transport,
  planner,
  ports = {},
  options = {},
}) {
  if (!goal || typeof goal.instruction !== "string" || !goal.instruction.trim())
    throw new Error("createWalkthroughEngine requires goal.instruction.");
  if (!transport || typeof transport.snapshot !== "function" || typeof transport.execute !== "function")
    throw new Error("createWalkthroughEngine requires transport.snapshot and transport.execute.");
  if (!planner || typeof planner.plan !== "function")
    throw new Error("createWalkthroughEngine requires planner.plan.");

  const runId = goal.id || makeRunId();
  const maxSteps = goal.maxSteps ?? 25;
  const maxStagnantSteps = goal.maxStagnantSteps ?? 3;
  const maxRepeatedActionAttempts = goal.maxRepeatedActionAttempts ?? 2;
  const autoDismissBlockers = goal.autoDismissBlockers !== false;
  const requireApprovalForCommit = goal.requireApprovalForCommit !== false;
  const allowSameSiteSubdomains = goal.allowSameSiteSubdomains === true;
  const allowedOrigins = new Set(goal.allowedOrigins ?? []);
  const vgConfig = normalizeVisualGuidance(options.visualGuidance);
  const redactSecrets = [
    ...(Array.isArray(options.redactSecrets) ? options.redactSecrets : []),
    ...(Array.isArray(vgConfig.redactSecrets) ? vgConfig.redactSecrets : []),
  ];
  const redact = (value) => redactSensitiveText(value, redactSecrets);
  const redactObj = (value) => redactDeep(value, redactSecrets);
  const goalCaption = redact(
    vgConfig.goalSummary || goal.instruction,
  ).slice(0, 140);

  let phase = "idle";
  let stepIndex = 0;
  let stagnantSteps = 0;
  let unverifiedCompletionRetries = 0;
  let missingDownloadRetries = 0;
  let commitCompleted = false;
  let pendingHandoff = null;
  let pendingActionContext = null;
  let lastSnapshot = null;
  let lastSanitized = null;
  let previousPlannerObservation = null;
  let lastModel = null;
  let plannerCalls = 0;
  const cumulativeUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  const history = [];
  const warnings = [];
  const userAnswers = [];
  const memoryNotes = [];
  const observedCorpus = [];
  const seenCorpusHashes = new Set();
  const actionAttempts = new Map();
  const telemetry = [];
  const resolvedHandoffKeys = new Set();

  const recordUsage = (usage, model) => {
    if (typeof model === "string" && model) lastModel = model;
    if (usage && typeof usage === "object") {
      cumulativeUsage.promptTokens += Number(usage.promptTokens ?? 0);
      cumulativeUsage.completionTokens += Number(usage.completionTokens ?? 0);
      cumulativeUsage.totalTokens += Number(usage.totalTokens ?? 0);
    }
  };

  const emitGuidance = async (cue) => {
    if (typeof transport.showGuidance !== "function") return;
    try {
      await transport.showGuidance({
        phase,
        stepIndex,
        maxSteps,
        goalSummary: goalCaption,
        ...cue,
        narration: redact(cue.narration ?? ""),
        ...(cue.targetLabel ? { targetLabel: redact(cue.targetLabel) } : {}),
        ...(cue.darkPatternBadge
          ? { darkPatternBadge: redact(cue.darkPatternBadge) }
          : {}),
      });
    } catch {}
  };

  const recordMemoryNote = (rawNote, heading = null) => {
    if (typeof rawNote !== "string" || !rawNote.trim()) return;
    const clean = redact(normalizeWhitespace(rawNote)).slice(0, 240);
    if (!clean) return;
    const entry =
      heading && !clean.toLowerCase().includes(String(heading).toLowerCase())
        ? `[${redact(String(heading)).slice(0, 60)}] ${clean}`
        : clean;
    if (!memoryNotes.includes(entry)) {
      memoryNotes.push(entry);
      if (memoryNotes.length > 24) memoryNotes.shift();
    }
  };

  const emitTelemetry = async (event) => {
    const stepUsage = event.usage ?? event.tokenUsage ?? null;
    const stepModel = event.model ?? lastModel ?? null;
    const clean = {
      timestamp: new Date().toISOString(),
      runId,
      stepIndex,
      phase,
      urlOriginPath: stripUrlQuery(event.urlOriginPath ?? lastSnapshot?.url ?? ""),
      domRevision: event.domRevision ?? lastSnapshot?.domRevision ?? 0,
      candidateCount: event.candidateCount ?? lastSanitized?.observation?.controls?.length ?? 0,
      blockerKinds: event.blockerKinds ?? (lastSanitized?.observation?.blockers ?? []).map((b) => b.kind),
      darkPatternFlags:
        event.darkPatternFlags ??
        (lastSanitized?.observation?.darkPatterns ?? []).map((d) => d.kind),
      plannerActionKind: event.plannerActionKind ?? null,
      targetLabel: event.targetLabel ? redact(event.targetLabel) : null,
      consequenceClass: event.consequenceClass ?? null,
      gateVerdict: event.gateVerdict ?? "observed",
      handoffKind: event.handoffKind ?? null,
      readbackVerified: event.readbackVerified ?? null,
      domChanged: event.domChanged ?? null,
      urlChanged: event.urlChanged ?? null,
      latencyMs: event.latencyMs ?? 0,
      tokenUsage: stepUsage,
      usage: stepUsage,
      cumulativeUsage: { ...cumulativeUsage },
      model: stepModel,
      narration: event.narration ? redact(event.narration) : null,
      ...(event.detail ? { detail: redact(event.detail) } : {}),
    };
    telemetry.push(clean);
    if (typeof ports.onTelemetry === "function") await ports.onTelemetry(clean);
    return clean;
  };

  const pauseForHandoff = async (handoff, actionCtx, telemetryMeta = {}) => {
    phase = "paused_handoff";
    pendingHandoff = handoff;
    pendingActionContext = actionCtx ?? null;
    const cueInfo = calmHandoffNarration(handoff);
    await emitGuidance({
      narration: cueInfo.narration,
      statusBadge: cueInfo.statusBadge,
      actionTag: cueInfo.actionTag,
      tone: cueInfo.tone,
      targetNodeId: actionCtx?.targetElement?.id ?? null,
      targetSelector:
        handoff.targetSelector ??
        handoff.details?.targetSelector ??
        actionCtx?.targetElement?.targetSelector ??
        null,
      darkPatternBadge: formatDarkPatternBadge(
        lastSanitized?.observation?.darkPatterns,
      ),
    });
    const telemetryEvent = await emitTelemetry({
      ...telemetryMeta,
      gateVerdict: "gated_handoff",
      handoffKind: handoff.kind,
      narration: cueInfo.narration,
      detail: handoff.summary,
    });
    return {
      status: "paused",
      phase,
      stepIndex,
      handoff,
      telemetryEvent,
      state: getState(),
    };
  };

  const resolveElement = (sanitized, ref) => {
    if (!ref) return null;
    if (sanitized.refToElement.has(ref)) return sanitized.refToElement.get(ref);
    // Defensive fallback if a model emitted raw snapshot element id or targetSelector
    const elements = Array.isArray(lastSnapshot?.elements)
      ? lastSnapshot.elements
      : [];
    const byId = elements.filter((el) => el.id === ref || el.selector === ref);
    if (byId.length === 1) return byId[0];
    const byTarget = elements.filter((el) => el.targetSelector === ref);
    if (byTarget.length === 1) return byTarget[0];
    return null;
  };

  const observePage = async () => {
    phase = "observing";
    const snapshot = await transport.snapshot({ structuredRegions: true });
    lastSnapshot = snapshot;
    lastSanitized = sanitizeObservationForPlanner(snapshot, options.sanitize);
    const hash = lastSanitized.observation.contentHash;
    if (!seenCorpusHashes.has(hash)) {
      seenCorpusHashes.add(hash);
      const corpus = extractSnapshotCorpus(snapshot);
      if (corpus) {
        observedCorpus.push(corpus);
        if (observedCorpus.length > 40) observedCorpus.shift();
      }
    }
    if (snapshot?.url) {
      try {
        const origin = new URL(snapshot.url).origin;
        if (allowedOrigins.size === 0) allowedOrigins.add(origin);
      } catch {}
    }
    return { snapshot, sanitized: lastSanitized };
  };

  const buildCommandForElement = (snapshot, element, action, extra = {}) => {
    const nodeId =
      typeof element.id === "string"
        ? element.id
        : typeof element.selector === "string"
          ? element.selector.split(":").at(-1)
          : undefined;
    const selector =
      typeof element.selector === "string"
        ? element.selector
        : snapshot?.snapshotId && nodeId !== undefined
          ? `${snapshot.snapshotId}:0:${nodeId}`
          : undefined;
    return {
      subaction: action,
      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(selector ? { selector } : {}),
      ...(element.targetSelector
        ? { expectedSelector: element.targetSelector }
        : {}),
      ...extra,
    };
  };

  const executeAndVerify = async ({
    beforeSnapshot,
    beforeSanitized,
    command,
    targetElement,
    actionKind,
    consequenceClass,
    plannerLatencyMs = 0,
    tokenUsage = null,
    commitGrant = undefined,
    gateVerdict = "allowed",
    attemptKey = undefined,
    note = undefined,
    reason = undefined,
  }) => {
    phase = "acting";
    const execStart = Date.now();
    let activeBeforeSnapshot = beforeSnapshot;
    let activeBeforeSanitized = beforeSanitized;
    let activeTarget = targetElement;
    let activeCommand = commitGrant ? { ...command, commitGrant } : command;
    let execResult;
    const extraForRetry = {
      ...(command.text !== undefined ? { text: command.text } : {}),
      ...(command.direction !== undefined ? { direction: command.direction } : {}),
    };
    const canLocalRetryStale =
      !commitGrant &&
      consequenceClass !== "commit" &&
      typeof targetElement?.targetSelector === "string" &&
      targetElement.targetSelector.length > 0;
    const expectedLabel =
      targetElement?.label || targetElement?.inferredLabel || "";
    const actionNarration = calmActionNarration(actionKind, expectedLabel, {
      direction: command.direction,
    });
    await emitGuidance({
      narration: actionNarration,
      actionKind,
      actionTag: calmActionTag(actionKind),
      tone: consequenceClass === "commit" ? "approval" : "active",
      targetNodeId: activeTarget?.id ?? null,
      targetSelector: activeTarget?.targetSelector ?? null,
      targetLabel: expectedLabel,
      darkPatternBadge: formatDarkPatternBadge(
        beforeSanitized?.observation?.darkPatterns,
      ),
      ripple: actionKind === "click" || actionKind === "follow",
    });

    for (let staleAttempt = 0; staleAttempt <= (canLocalRetryStale ? 2 : 0); staleAttempt++) {
      try {
        execResult = await transport.execute(activeCommand);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        warnings.push(`Action failed: ${msg}`);
        history.push({
          stepIndex,
          action: actionKind,
          target: redact(activeTarget?.label || activeTarget?.inferredLabel || ""),
          outcome: "error",
          error: redact(msg),
        });
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: actionKind,
          targetLabel: activeTarget?.label || activeTarget?.inferredLabel || null,
          consequenceClass,
          gateVerdict: "blocked_policy",
          latencyMs: plannerLatencyMs + (Date.now() - execStart),
          tokenUsage,
          detail: msg,
        });
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
      }
      if (execResult?.error?.kind !== "STALE_REF" || !canLocalRetryStale || staleAttempt === 2)
        break;
      const { snapshot: freshSnap, sanitized: freshSan } = await observePage();
      if (stripUrlQuery(freshSnap?.url ?? "") !== stripUrlQuery(activeBeforeSnapshot?.url ?? ""))
        break;
      const matches = (Array.isArray(freshSnap?.elements) ? freshSnap.elements : []).filter(
        (el) =>
          el &&
          !el.disabled &&
          el.targetSelector === targetElement.targetSelector &&
          el.tag === targetElement.tag &&
          (el.label || el.inferredLabel || "") === expectedLabel,
      );
      if (matches.length !== 1) break;
      activeBeforeSnapshot = freshSnap;
      activeBeforeSanitized = freshSan;
      activeTarget = matches[0];
      activeCommand = buildCommandForElement(
        freshSnap,
        matches[0],
        command.subaction ?? actionKind,
        extraForRetry,
      );
    }
    beforeSnapshot = activeBeforeSnapshot;
    beforeSanitized = activeBeforeSanitized;
    targetElement = activeTarget;

    if (execResult?.error) {
      const kind = execResult.error.kind ?? "ERROR";
      const reason = execResult.error.reason ?? execResult.error.message ?? kind;
      if (reason === "file-upload-requires-host-picker") {
        return pauseForHandoff(
          {
            kind: "NeedsFileUpload",
            summary: `Choose a file for "${targetElement?.label || "file upload"}".`,
            targetSelector: targetElement?.targetSelector ?? null,
            accept: execResult.error.accept ?? targetElement?.fileInput?.accept ?? null,
            multiple: execResult.error.multiple === true,
          },
          { command, targetElement, actionKind },
          {
            plannerActionKind: actionKind,
            targetLabel: targetElement?.label ?? null,
            consequenceClass: "person_only",
            latencyMs: plannerLatencyMs + (Date.now() - execStart),
            tokenUsage,
          },
        );
      }
      if (kind === "STALE_REF") {
        if (attemptKey) {
          const prev = actionAttempts.get(attemptKey) ?? 0;
          if (prev > 0) actionAttempts.set(attemptKey, prev - 1);
        }
        warnings.push(
          `The page updated while executing ${actionKind} on "${redact(targetElement?.label || "")}" (STALE_REF). A fresh snapshot has been observed; choose the updated ref if still needed.`,
        );
        history.push({
          stepIndex,
          action: actionKind,
          target: redact(targetElement?.label || ""),
          outcome: "stale_ref",
        });
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: actionKind,
          targetLabel: targetElement?.label ?? null,
          consequenceClass,
          gateVerdict: "stale_ref",
          latencyMs: plannerLatencyMs + (Date.now() - execStart),
          tokenUsage,
          detail: `${kind}: ${reason}`,
        });
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
      }
      warnings.push(`Browser refused ${actionKind} (${kind}): ${reason}`);
      history.push({
        stepIndex,
        action: actionKind,
        target: redact(targetElement?.label || ""),
        outcome: `refused:${kind}`,
        urlChanged: false,
        domChanged: false,
      });
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: actionKind,
        targetLabel: targetElement?.label ?? null,
        consequenceClass,
        gateVerdict: "blocked_policy",
        latencyMs: plannerLatencyMs + (Date.now() - execStart),
        tokenUsage,
        detail: `${kind}: ${reason}`,
      });
      stepIndex++;
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    // Post-action verification: fresh snapshot + readback checks
    phase = "verifying";
    const { snapshot: afterSnapshot, sanitized: afterSanitized } = await observePage();
    const urlChanged = afterSnapshot.url !== beforeSnapshot.url;
    const domChanged =
      afterSnapshot.domRevision !== beforeSnapshot.domRevision ||
      afterSanitized.observation.contentHash !== beforeSanitized.observation.contentHash;
    let readbackVerified = true;
    if (actionKind === "fill") {
      if (afterSnapshot.inputReadback) {
        readbackVerified = afterSnapshot.inputReadback.matches === true;
      } else if (targetElement?.targetSelector) {
        const afterEl = (afterSnapshot.elements ?? []).find(
          (el) => el.targetSelector === targetElement.targetSelector,
        );
        readbackVerified = afterEl ? afterEl.hasInput === true || command.text === "" : domChanged;
      }
    } else if (actionKind === "select") {
      if (targetElement?.targetSelector) {
        const afterEl = (afterSnapshot.elements ?? []).find(
          (el) => el.targetSelector === targetElement.targetSelector,
        );
        readbackVerified = afterEl
          ? domChanged ||
            (afterEl.selectedLabel &&
              afterEl.selectedLabel.toLowerCase() ===
                String(command.text ?? "").trim().toLowerCase()) ||
            afterEl.checked === true ||
            afterEl.hasInput === true
          : domChanged;
      }
    }

    if (afterSnapshot.effectViolation) {
      phase = "blocked";
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: actionKind,
        targetLabel: targetElement?.label ?? null,
        consequenceClass,
        gateVerdict: "blocked_policy",
        readbackVerified: false,
        domChanged,
        urlChanged,
        latencyMs: plannerLatencyMs + (Date.now() - execStart),
        tokenUsage,
        detail: `effectViolation:${afterSnapshot.effectViolation}`,
      });
      return {
        status: "blocked",
        phase,
        stepIndex,
        reason: `Unexpected page side-effect (${afterSnapshot.effectViolation}); observe before continuing.`,
        telemetryEvent,
        state: getState(),
      };
    }

    const confirmedSameValue =
      (actionKind === "fill" || actionKind === "select") &&
      readbackVerified === true;
    const downloaded = execResult?.downloaded === true;
    if (
      !urlChanged &&
      !domChanged &&
      actionKind !== "scroll" &&
      !confirmedSameValue &&
      !downloaded
    ) {
      stagnantSteps++;
      warnings.push(
        `Previous ${actionKind} on "${redact(targetElement?.label || "")}" produced no observable page change.`,
      );
    } else {
      stagnantSteps = 0;
    }

    if (consequenceClass === "commit" && gateVerdict === "allowed") {
      commitCompleted = true;
    }
    if (
      (actionKind === "fill" || actionKind === "select") &&
      readbackVerified === true &&
      domChanged
    ) {
      const urlPath = stripUrlQuery(beforeSnapshot?.url ?? "");
      const clickPrefix = `${urlPath}|click|`;
      const followPrefix = `${urlPath}|follow|`;
      for (const k of [...actionAttempts.keys()]) {
        if (k.startsWith(clickPrefix) || k.startsWith(followPrefix)) {
          actionAttempts.delete(k);
        }
      }
    }

    const viewLabelOf = (obs) => {
      if (!obs || typeof obs !== "object") return "";
      const h1 = obs.pageHeading ? normalizeWhitespace(String(obs.pageHeading)) : "";
      const sub = (Array.isArray(obs.headings) ? obs.headings : []).find(
        (h) => h?.text && normalizeWhitespace(String(h.text)).toLowerCase() !== h1.toLowerCase(),
      )?.text;
      return sub ? `${h1 ? `${h1} / ` : ""}${normalizeWhitespace(String(sub))}` : h1;
    };
    const beforeObs = beforeSanitized?.observation;
    const afterObs = afterSanitized?.observation;
    const beforeViewLabel = viewLabelOf(beforeObs);
    const afterViewLabel = viewLabelOf(afterObs);
    const switchedView =
      urlChanged ||
      (Boolean(beforeViewLabel) &&
        Boolean(afterViewLabel) &&
        beforeViewLabel !== afterViewLabel);
    if (
      !note &&
      (actionKind === "click" || actionKind === "follow") &&
      switchedView &&
      !beforeSanitized?.hasPaymentCredentialField &&
      !(Array.isArray(beforeObs?.controls) && beforeObs.controls.some((c) => c.sensitive))
    ) {
      const heading = beforeObs?.pageHeading || beforeObs?.title || null;
      const headingNorm = heading ? normalizeWhitespace(String(heading)).toLowerCase() : "";
      const prefixTag = heading ? `[${redact(String(heading)).slice(0, 60)}] ` : null;
      const alreadyHasHeadingNote =
        prefixTag !== null && memoryNotes.some((n) => n.startsWith(prefixTag));
      if (!alreadyHasHeadingNote) {
        const lines = extractNonNavFactLines(beforeObs).filter(
          (l) => l.toLowerCase() !== headingNorm,
        );
        const autoSummary = redact(lines.slice(0, 4).join(" · ")).slice(0, 140).trim();
        if (autoSummary.length >= 4) {
          recordMemoryNote(autoSummary, heading);
        }
      }
    }

    const compactReason =
      !note &&
      typeof reason === "string" &&
      reason.trim() &&
      reason.trim() !== "Planner step" &&
      !/^Clef (?:selected|filled|batched|updated|handoff) /i.test(reason.trim())
        ? redact(normalizeWhitespace(reason)).slice(0, 100)
        : undefined;

    history.push({
      stepIndex,
      action: actionKind,
      target: redact(
        targetElement?.label || targetElement?.inferredLabel || "",
      ),
      ...((actionKind === "fill" || actionKind === "select") &&
      !targetElement?.sensitive &&
      typeof command.text === "string"
        ? { value: redact(command.text).slice(0, 100) }
        : {}),
      ...(downloaded ? { downloaded: true } : {}),
      ...(beforeSanitized?.observation?.pageHeading
        ? { fromHeading: beforeSanitized.observation.pageHeading }
        : {}),
      ...(note ? { note: redact(note) } : {}),
      ...(compactReason ? { reason: compactReason } : {}),
      outcome: downloaded ? "downloaded" : "dispatched",
      urlChanged,
      domChanged,
      readbackVerified,
    });

    const telemetryEvent = await emitTelemetry({
      urlOriginPath: afterSnapshot.url,
      domRevision: afterSnapshot.domRevision,
      plannerActionKind: actionKind,
      targetLabel: targetElement?.label || targetElement?.inferredLabel || null,
      consequenceClass,
      gateVerdict,
      readbackVerified,
      domChanged,
      urlChanged,
      latencyMs: plannerLatencyMs + (Date.now() - execStart),
      tokenUsage,
      narration: actionNarration,
    });
    stepIndex++;

    if (stagnantSteps >= maxStagnantSteps) {
      phase = "blocked";
      return {
        status: "blocked",
        phase,
        stepIndex,
        reason: `Walkthrough stalled after ${stagnantSteps} consecutive actions with no page change.`,
        telemetryEvent,
        state: getState(),
      };
    }

    return {
      status: "continue",
      phase,
      stepIndex,
      telemetryEvent,
      state: getState(),
    };
  };

  async function resume(resolution = {}) {
    if (phase !== "paused_handoff" || !pendingHandoff) {
      throw new Error("Cannot resume walkthrough when not paused on a handoff.");
    }
    const handoff = pendingHandoff;
    const actionCtx = pendingActionContext;
    pendingHandoff = null;
    pendingActionContext = null;

    if (resolution.kind === "cancelled" || resolution.kind === "rejected") {
      const reason = redact(
        resolution.reason || `Handoff ${handoff.kind} was ${resolution.kind}.`,
      );
      if (handoff.kind === "NeedsCommitApproval") {
        warnings.push(`User declined commit action: ${reason}`);
        userAnswers.push({ question: handoff.summary, answer: `Declined (${reason})` });
        phase = "observing";
        return { status: "continue", phase, stepIndex, state: getState() };
      }
      phase = "blocked";
      const telemetryEvent = await emitTelemetry({
        gateVerdict: "blocked_policy",
        handoffKind: handoff.kind,
        detail: reason,
      });
      return { status: "blocked", phase, stepIndex, reason, telemetryEvent, state: getState() };
    }

    if (handoff.kind === "NeedsUntrustedOriginApproval") {
      if (resolution.allowOrigin) allowedOrigins.add(resolution.allowOrigin);
      history.push({
        stepIndex,
        action: "handoff:NeedsUntrustedOriginApproval",
        target: redact(handoff.targetOrigin || handoff.summary || ""),
        outcome: "approved",
      });
      stepIndex++;
      phase = "observing";
      return { status: "continue", phase, stepIndex, state: getState() };
    }
    if (handoff.kind === "NeedsUserDisambiguation") {
      const answerText = resolution.answer
        ? redact(String(resolution.answer))
        : "Proceed with goal";
      userAnswers.push({
        question: handoff.summary,
        answer: answerText,
      });
      resolvedHandoffKeys.add(
        `disambig:${normalizeWhitespace(handoff.summary).toLowerCase()}`,
      );
      history.push({
        stepIndex,
        action: "handoff:NeedsUserDisambiguation",
        target: redact(handoff.summary).slice(0, 120),
        outcome: "answered",
      });
      stepIndex++;
      phase = "observing";
      return { status: "continue", phase, stepIndex, state: getState() };
    }
    if (
      handoff.kind === "NeedsPrivateSignIn" ||
      handoff.kind === "NeedsMFA" ||
      handoff.kind === "NeedsCaptcha" ||
      handoff.kind === "NeedsFileUpload"
    ) {
      const beforeUrlPath = stripUrlQuery(lastSnapshot?.url ?? "");
      resolvedHandoffKeys.add(`${handoff.kind}:${beforeUrlPath}`);
      if (handoff.targetSelector) {
        resolvedHandoffKeys.add(
          `${handoff.kind}:${beforeUrlPath}:${handoff.targetSelector}`,
        );
      }
      stagnantSteps = 0;
      phase = "observing";
      const { snapshot: afterSnap, sanitized: afterSan } = await observePage();
      const afterUrlPath = stripUrlQuery(afterSnap?.url ?? "");
      if (afterUrlPath === beforeUrlPath) {
        resolvedHandoffKeys.add(
          `${handoff.kind}:${afterUrlPath}:${afterSan.observation.contentHash}`,
        );
      }
      history.push({
        stepIndex,
        action: `handoff:${handoff.kind}`,
        target: redact(
          handoff.targetLabel || handoff.summary || "",
        ).slice(0, 120),
        outcome: "human_completed",
      });
      stepIndex++;
      return { status: "continue", phase, stepIndex, state: getState() };
    }
    if (handoff.kind === "NeedsCommitApproval") {
      if (resolution.humanCompleted === true) {
        commitCompleted = true;
        stagnantSteps = 0;
        phase = "observing";
        await observePage();
        history.push({
          stepIndex,
          action: actionCtx?.actionKind ?? "commit",
          target: redact(actionCtx?.targetElement?.label ?? ""),
          outcome: "human_completed",
        });
        stepIndex++;
        return { status: "continue", phase, stepIndex, state: getState() };
      }
      if (actionCtx && (resolution.commitGrant || resolution.approved === true)) {
        // Re-observe to ensure target is still valid before executing approved commit
        const beforeSnapshot = lastSnapshot;
        const beforeSanitized = lastSanitized;
        return executeAndVerify({
          beforeSnapshot,
          beforeSanitized,
          command: actionCtx.command,
          targetElement: actionCtx.targetElement,
          actionKind: actionCtx.actionKind,
          consequenceClass: "commit",
          commitGrant: resolution.commitGrant,
          gateVerdict: "allowed",
        });
      }
      phase = "blocked";
      return {
        status: "blocked",
        phase,
        stepIndex,
        reason: "Commit approval resumed without commitGrant or humanCompleted.",
        state: getState(),
      };
    }

    phase = "observing";
    return { status: "continue", phase, stepIndex, state: getState() };
  }

  async function step() {
    if (phase === "paused_handoff") {
      return {
        status: "paused",
        phase,
        stepIndex,
        handoff: pendingHandoff,
        state: getState(),
      };
    }
    if (phase === "completed" || phase === "blocked" || phase === "failed") {
      return { status: phase, phase, stepIndex, state: getState() };
    }
    if (stepIndex >= maxSteps) {
      phase = "blocked";
      const telemetryEvent = await emitTelemetry({
        gateVerdict: "blocked_loop",
        detail: `Reached maxSteps (${maxSteps})`,
      });
      return {
        status: "blocked",
        phase,
        stepIndex,
        reason: `Reached maximum walkthrough step budget (${maxSteps}).`,
        telemetryEvent,
        state: getState(),
      };
    }

    const { snapshot, sanitized } = await observePage();
    const currentUrl = snapshot?.url ?? "";

    // 1. Origin safety port check
    if (typeof ports.checkOriginSafety === "function" && currentUrl) {
      const safety = await ports.checkOriginSafety(currentUrl);
      if (safety && safety.safe === false) {
        phase = "blocked";
        const telemetryEvent = await emitTelemetry({
          gateVerdict: "blocked_policy",
          detail: safety.reason || "Origin refused by host safety check",
        });
        return {
          status: "blocked",
          phase,
          stepIndex,
          reason: safety.reason || "Unsafe or lookalike origin blocked.",
          telemetryEvent,
          state: getState(),
        };
      }
    }

    // 2. Deterministic CAPTCHA / blocking login-wall pre-check
    const blockers = Array.isArray(snapshot?.blockers) ? snapshot.blockers : [];
    const captchaBlocker = blockers.find((b) => b.kind === "captcha");
    if (captchaBlocker) {
      return pauseForHandoff(
        {
          kind: "NeedsCaptcha",
          summary:
            "A human verification challenge (CAPTCHA) is blocking this page. Please complete it to continue.",
          text: redact(captchaBlocker.text ?? ""),
        },
        null,
        { consequenceClass: "person_only" },
      );
    }

    const loginBlocker = blockers.find(
      (b) => b.kind === "login-wall" && b.covers !== "partial",
    );
    const loginKey = `NeedsPrivateSignIn:${stripUrlQuery(currentUrl)}`;
    if (loginBlocker && !resolvedHandoffKeys.has(loginKey)) {
      return pauseForHandoff(
        {
          kind: "NeedsPrivateSignIn",
          summary:
            "This page requires you to sign in privately before the walkthrough can continue.",
          urlOriginPath: stripUrlQuery(currentUrl),
          text: redact(loginBlocker.text ?? ""),
        },
        null,
        { consequenceClass: "person_only" },
      );
    }

    // 3. Safe automatic blocker dismissal for unsolicited blockers (cookie rejectRef,
    //    upsell modals, or landing/navigation-triggered modals — never auto-closing a
    //    non-upsell dialog intentionally opened by the planner's previous click).
    if (autoDismissBlockers) {
      const dismissPlan = dismissBlockerCommand(snapshot, { preferReject: true });
      if (dismissPlan) {
        const prevStep = history.at(-1);
        const openedByPlannerClick =
          prevStep?.action === "click" && prevStep?.urlChanged === false;
        const isUpsellModal =
          dismissPlan.blocker.kind === "modal" &&
          sanitized.observation.darkPatterns.some(
            (dp) => dp.kind === "upsell-modal",
          );
        const shouldAutoDismiss =
          dismissPlan.blocker.kind === "cookie-consent" ||
          ((dismissPlan.blocker.covers === "viewport" ||
            dismissPlan.blocker.covers === "target") &&
            (dismissPlan.blocker.kind !== "modal" ||
              isUpsellModal ||
              !openedByPlannerClick));
        if (shouldAutoDismiss) {
          const attemptKey = `dismiss:${stripUrlQuery(currentUrl)}:${dismissPlan.element.targetSelector ?? dismissPlan.element.id}`;
          const tries = actionAttempts.get(attemptKey) ?? 0;
          if (tries < 1) {
            actionAttempts.set(attemptKey, tries + 1);
            return executeAndVerify({
              beforeSnapshot: snapshot,
              beforeSanitized: sanitized,
              command: dismissPlan.command,
              targetElement: dismissPlan.element,
              actionKind: "dismiss_blocker",
              consequenceClass: "observe",
              gateVerdict: "auto_dismissed",
            });
          }
        }
      }
    }

    // 4. Plan next step with redacted semantic observation
    phase = "planning";
    const stepWarnings = [...warnings.splice(0)];
    for (const dp of sanitized.observation.darkPatterns) {
      stepWarnings.push(
        `Dark pattern (${dp.kind}): ${dp.label ? `"${dp.label}" — ` : ""}${dp.text}`,
      );
    }
    const planResult = await planner.plan({
      goal: {
        instruction: goal.instruction,
        constraints: goal.constraints ?? [],
      },
      stepIndex,
      maxSteps,
      observation: sanitized.observation,
      previousObservation: previousPlannerObservation,
      memoryNotes,
      history,
      warnings: stepWarnings,
      userAnswers,
    });
    previousPlannerObservation = sanitized.observation;
    plannerCalls++;
    const stepTokenUsage = planResult?.usage ?? planResult?.tokenUsage ?? null;
    recordUsage(stepTokenUsage, planResult?.model ?? null);

    if (!planResult?.action) {
      const err = planResult?.parseError || "Planner returned no valid action.";
      warnings.push(err);
      const telemetryEvent = await emitTelemetry({
        gateVerdict: "blocked_policy",
        latencyMs: planResult?.latencyMs ?? 0,
        tokenUsage: stepTokenUsage,
        usage: stepTokenUsage,
        model: planResult?.model ?? lastModel,
        narration: "Retrying next step after planner error…",
        detail: err,
      });
      stepIndex++;
      stagnantSteps++;
      if (stagnantSteps >= maxStagnantSteps) {
        phase = "failed";
        await emitGuidance({
          narration: "Walkthrough stopped after repeated planner errors",
          statusBadge: "Stopped",
          tone: "blocked",
          pauseMs: vgConfig.completePauseMs,
        });
        return {
          status: "failed",
          phase,
          stepIndex,
          reason: err,
          telemetryEvent,
          state: getState(),
        };
      }
      return { status: "continue", phase, stepIndex, telemetryEvent, state: getState() };
    }

    const action = planResult.action;
    const plannerLatencyMs = planResult.latencyMs ?? 0;
    const tokenUsage = stepTokenUsage;
    if (typeof action.note === "string" && action.note.trim()) {
      recordMemoryNote(action.note, sanitized.observation.pageHeading);
    }

    // 5. Handle non-DOM planner actions
    if (action.kind === "complete") {
      const obs = sanitized.observation;
      const goalWantsSubmissionConfirmation =
        goalMentions(
          goal,
          /\b(?:pay|submit|book|place order|checkout|transfer|schedule|cancel|enroll|unenroll|register|send)\b/i,
        ) &&
        goalMentions(
          goal,
          /\b(?:confirmation|receipt|reference|order\s*(?:id|number|#)|booking\s*(?:id|number|#))\b/i,
        ) &&
        !goalMentions(
          goal,
          /\b(?:make no changes|do not (?:submit|pay|change|modify)|without (?:submitting|paying))\b/i,
        );
      const pageHasConfirmation =
        CONFIRMATION_OR_DONE_PATTERN.test(
          `${obs.title ?? ""} ${obs.pageHeading ?? ""}`,
        ) ||
        CONFIRMATION_TEXT_PATTERN.test(String(obs.textExcerpt ?? "").slice(0, 600));
      const hasActiveCommitButton = (Array.isArray(obs.controls) ? obs.controls : []).some(
        (c) => c.consequence === "commit" && !c.disabled,
      );
      if (
        goalWantsSubmissionConfirmation &&
        !commitCompleted &&
        !pageHasConfirmation &&
        hasActiveCommitButton &&
        unverifiedCompletionRetries < 1
      ) {
        unverifiedCompletionRetries++;
        warnings.push(
          "Completion rejected: the goal asks to submit and obtain a confirmation, no final [COMMIT] action has been executed yet, and an enabled [COMMIT] button is still visible on this page. Click the [COMMIT] button first and wait for the confirmation screen before emitting complete.",
        );
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: "complete",
          gateVerdict: "blocked_policy",
          readbackVerified: false,
          latencyMs: plannerLatencyMs,
          tokenUsage,
          narration: "Submitting final action before completing…",
          detail: "premature-complete-before-commit",
        });
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
      }
      const goalWantsConfirmationCode = goalMentions(
        goal,
        /\b(?:confirmation|receipt|reference)\s+(?:number|code|id|#)\b/i,
      );
      if (goalWantsConfirmationCode && unverifiedCompletionRetries < 1) {
        const factsHasCode = Boolean(
          action.extractedFacts &&
            Object.entries(action.extractedFacts).some(
              ([k, v]) =>
                /(?:confirm|receipt|ref|order|booking)/i.test(k) &&
                typeof v === "string" &&
                /\d/.test(v.trim()) &&
                v.trim().length >= 3,
            ),
        );
        const quotesText = (action.quotes ?? []).join(" ");
        const currentPageText = [
          obs.title ?? "",
          obs.pageHeading ?? "",
          obs.textExcerpt ?? "",
          ...(Array.isArray(obs.cards)
            ? obs.cards.flatMap((c) => [c.heading ?? "", ...(c.textLines ?? [])])
            : []),
          ...(Array.isArray(obs.tables)
            ? obs.tables.flatMap((t) => (t.rows ?? []).flatMap((r) => r.cells ?? []))
            : []),
        ].join(" ");
        const hasNavControl = (Array.isArray(obs.controls) ? obs.controls : []).some(
          (c) => !c.disabled && ["a", "button"].includes(String(c.tag ?? "").toLowerCase()),
        );
        if (
          !factsHasCode &&
          !hasConfirmationCode(quotesText) &&
          !hasConfirmationCode(currentPageText) &&
          hasNavControl
        ) {
          unverifiedCompletionRetries++;
          warnings.push(
            "Completion rejected: the goal asks for a confirmation/reference/receipt number, but no confirmation code is visible on this page yet. Open the relevant details, activity, or confirmation link/button to locate the confirmation number before emitting complete.",
          );
          const telemetryEvent = await emitTelemetry({
            plannerActionKind: "complete",
            gateVerdict: "blocked_policy",
            readbackVerified: false,
            latencyMs: plannerLatencyMs,
            tokenUsage,
            narration: "Looking for confirmation number in details…",
            detail: "missing-requested-confirmation-id",
          });
          stepIndex++;
          return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
        }
      }
      const goalWantsDownload =
        goalMentions(
          goal,
          /\b(?:download|export|save\s+(?:the\s+)?(?:pdf|statement|receipt|invoice|bill|document|policy|eob|summary|file))\b/i,
        ) &&
        !goalMentions(goal, /\b(?:do not download|without downloading)\b/i);
      const anyHistoryDownload = history.some((h) => h.downloaded === true);
      if (
        goalWantsDownload &&
        !anyHistoryDownload &&
        typeof ports.observeDownload === "function" &&
        missingDownloadRetries < 2
      ) {
        const obsDl = await ports.observeDownload({}).catch(() => null);
        const downloadCount =
          typeof obsDl?.count === "number"
            ? obsDl.count
            : Array.isArray(obsDl?.downloads)
              ? obsDl.downloads.length
              : 0;
        const controlsList = Array.isArray(obs.controls) ? obs.controls : [];
        const hasDownloadOrExpandable = controlsList.some(
          (c) =>
            !c.disabled &&
            (c.expanded === false ||
              /\b(?:download|pdf|statement|document|policy|bill|receipt|invoice|eob|declaration|view|expand|details)\b/i.test(
                String(c.label ?? ""),
              )),
        );
        if (downloadCount === 0 && hasDownloadOrExpandable) {
          missingDownloadRetries++;
          warnings.push(
            "Completion rejected: the goal asks to download a file, but 0 downloads have been recorded yet. Expand the relevant section or click the download link/button before emitting complete.",
          );
          const telemetryEvent = await emitTelemetry({
            plannerActionKind: "complete",
            gateVerdict: "blocked_policy",
            readbackVerified: false,
            latencyMs: plannerLatencyMs,
            tokenUsage,
            narration: "Locating requested file download…",
            detail: "missing-requested-download",
          });
          stepIndex++;
          return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
        }
      }
      const quoteCheck = verifyCompletionQuotes(
        action.quotes,
        observedCorpus.length > 0 ? observedCorpus : snapshot,
      );
      if (!quoteCheck.verified && unverifiedCompletionRetries < 1) {
        unverifiedCompletionRetries++;
        warnings.push(
          `Completion rejected: claimed quotes were not found verbatim on any visited page (${quoteCheck.missing.join("; ")}). Quote only text actually observed during the walkthrough.`,
        );
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: "complete",
          gateVerdict: "blocked_policy",
          readbackVerified: false,
          latencyMs: plannerLatencyMs,
          tokenUsage,
          narration: "Double-checking confirmation details on screen…",
          detail: `unverified-quotes:${quoteCheck.missing.length}`,
        });
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
      }
      phase = "completed";
      const doneNarration = quoteCheck.verified
        ? "Done — confirmation verified"
        : "Done — walkthrough completed";
      await emitGuidance({
        narration: doneNarration,
        statusBadge: "Done — verified",
        tone: "success",
        pauseMs: vgConfig.completePauseMs,
      });
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: "complete",
        consequenceClass: "observe",
        gateVerdict: "allowed",
        readbackVerified: quoteCheck.verified,
        latencyMs: plannerLatencyMs,
        tokenUsage,
        narration: doneNarration,
        detail: action.summary,
      });
      return {
        status: "completed",
        phase,
        stepIndex,
        summary: redact(action.summary),
        quotes: action.quotes.map((q) => redact(q)),
        extractedFacts: action.extractedFacts
          ? redactDeep(action.extractedFacts, redactSecrets)
          : null,
        quotesVerified: quoteCheck.verified,
        telemetryEvent,
        state: getState(),
      };
    }

    if (action.kind === "block") {
      const reason = redact(action.reason);
      phase = "blocked";
      const blockNarration = `Stopped — ${reason.slice(0, 110)}`;
      await emitGuidance({
        narration: blockNarration,
        statusBadge: "Stopped",
        tone: "blocked",
        pauseMs: vgConfig.completePauseMs,
      });
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: "block",
        gateVerdict: "blocked_policy",
        handoffKind: action.handoffKind ?? null,
        latencyMs: plannerLatencyMs,
        tokenUsage,
        narration: blockNarration,
        detail: reason,
      });
      return {
        status: "blocked",
        phase,
        stepIndex,
        reason,
        telemetryEvent,
        state: getState(),
      };
    }

    if (action.kind === "request_handoff") {
      const targetElement = action.ref
        ? resolveElement(sanitized, action.ref)
        : null;
      const urlPath = stripUrlQuery(currentUrl);
      const stateHandoffKey = `${action.handoffKind}:${urlPath}:${sanitized.observation.contentHash}`;
      const targetHandoffKey = targetElement?.targetSelector
        ? `${action.handoffKind}:${urlPath}:${targetElement.targetSelector}`
        : null;
      const pageElements = Array.isArray(snapshot?.elements)
        ? snapshot.elements
        : [];
      const editableSensitive = pageElements.filter(
        (el) =>
          !el.scrollOnly &&
          !el.disabled &&
          !el.readOnly &&
          (action.handoffKind === "NeedsMFA"
            ? el.sensitive === "one-time-code"
            : ["password", "payment-card", "bank-account", "government-id"].includes(
                el.sensitive,
              )),
      );
      const allSensitiveFilled =
        (action.handoffKind === "NeedsPrivateSignIn" ||
          action.handoffKind === "NeedsMFA") &&
        editableSensitive.length > 0 &&
        editableSensitive.every((el) => el.hasInput === true);
      const targetAlreadySatisfied =
        ((action.handoffKind === "NeedsPrivateSignIn" ||
          action.handoffKind === "NeedsMFA") &&
          targetElement?.hasInput === true) ||
        (action.handoffKind === "NeedsFileUpload" &&
          targetElement?.fileInput?.hasFiles === true);
      const allFilesUploaded =
        action.handoffKind === "NeedsFileUpload" &&
        sanitized.observation.fileInputs.length > 0 &&
        sanitized.observation.fileInputs.every((fi) => fi.hasFiles === true);
      const hasEmptyTargetOrSensitive =
        ((action.handoffKind === "NeedsPrivateSignIn" ||
          action.handoffKind === "NeedsMFA") &&
          (targetElement?.hasInput === false ||
            (targetElement === null &&
              editableSensitive.some((el) => el.hasInput !== true)))) ||
        (action.handoffKind === "NeedsFileUpload" &&
          (targetElement?.fileInput?.hasFiles === false ||
            (targetElement === null &&
              sanitized.observation.fileInputs.some((fi) => fi.hasFiles !== true))));
      const alreadyCompletedOnState =
        !hasEmptyTargetOrSensitive &&
        (resolvedHandoffKeys.has(stateHandoffKey) ||
          (targetHandoffKey !== null &&
            resolvedHandoffKeys.has(targetHandoffKey) &&
            targetAlreadySatisfied));
      if (
        allSensitiveFilled ||
        targetAlreadySatisfied ||
        allFilesUploaded ||
        alreadyCompletedOnState
      ) {
        warnings.push(
          `The user already completed ${action.handoffKind} and the sensitive/upload fields on this page are already filled (hasInput=true). Do NOT call request_handoff again — proceed directly to submit, continue, or the next step.`,
        );
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: action.kind,
          targetLabel: targetElement?.label ?? null,
          consequenceClass: "observe",
          gateVerdict: "blocked_loop",
          handoffKind: action.handoffKind,
          latencyMs: plannerLatencyMs,
          tokenUsage,
          detail: `handoff-already-completed:${action.handoffKind}`,
        });
        stepIndex++;
        stagnantSteps++;
        if (stagnantSteps >= maxStagnantSteps) {
          phase = "blocked";
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason: `Loop fence triggered after repeated ${action.handoffKind} requests on already-completed fields.`,
            telemetryEvent,
            state: getState(),
          };
        }
        return {
          status: "continue",
          phase: "verifying",
          stepIndex,
          telemetryEvent,
          state: getState(),
        };
      }
      return pauseForHandoff(
        {
          kind: action.handoffKind,
          summary: redact(action.summary),
          ...(targetElement?.label
            ? { targetLabel: redact(targetElement.label) }
            : {}),
          ...(targetElement?.targetSelector
            ? { targetSelector: targetElement.targetSelector }
            : {}),
          ...(action.details ? { details: redactObj(action.details) } : {}),
        },
        null,
        {
          plannerActionKind: action.kind,
          targetLabel: targetElement?.label ?? null,
          consequenceClass: "person_only",
          latencyMs: plannerLatencyMs,
          tokenUsage,
        },
      );
    }

    if (action.kind === "ask_user") {
      const qKey = `disambig:${normalizeWhitespace(action.question).toLowerCase()}`;
      if (resolvedHandoffKeys.has(qKey) || userAnswers.length >= 3) {
        warnings.push(
          "The user already answered your question (see userAnswers). Do NOT call ask_user again — act directly on the user's answer or goal.",
        );
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: action.kind,
          consequenceClass: "observe",
          gateVerdict: "blocked_loop",
          handoffKind: "NeedsUserDisambiguation",
          latencyMs: plannerLatencyMs,
          tokenUsage,
          detail: "repeated-ask-user",
        });
        stepIndex++;
        stagnantSteps++;
        if (stagnantSteps >= maxStagnantSteps) {
          phase = "blocked";
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason: "Loop fence triggered after repeated ask_user prompts.",
            telemetryEvent,
            state: getState(),
          };
        }
        return {
          status: "continue",
          phase: "verifying",
          stepIndex,
          telemetryEvent,
          state: getState(),
        };
      }
      return pauseForHandoff(
        {
          kind: "NeedsUserDisambiguation",
          summary: redact(action.question),
          options: action.options.map((opt) => redact(String(opt))),
        },
        null,
        {
          plannerActionKind: action.kind,
          consequenceClass: "observe",
          latencyMs: plannerLatencyMs,
          tokenUsage,
        },
      );
    }

    if (action.kind === "request_host_port") {
      const portMap = {
        file_upload: ports.requestFileUpload,
        observe_download: ports.observeDownload,
        calendar_reminder: ports.proposeCalendarReminder,
        verification_channel: ports.lookupVerificationChannel,
      };
      const fn = portMap[action.port];
      if (typeof fn !== "function") {
        if (action.port === "file_upload") {
          return pauseForHandoff(
            {
              kind: "NeedsFileUpload",
              summary: redact(action.reason),
              details: redactObj(action.payload),
            },
            null,
            {
              plannerActionKind: action.kind,
              consequenceClass: "person_only",
              latencyMs: plannerLatencyMs,
              tokenUsage,
            },
          );
        }
        warnings.push(`Host capability port "${action.port}" is unavailable.`);
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, state: getState() };
      }
      const portResult = await fn(action.payload);
      const portSummary = (() => {
        if (!portResult || typeof portResult !== "object") return undefined;
        const parts = [];
        if (typeof portResult.count === "number") parts.push(`count=${portResult.count}`);
        if (Array.isArray(portResult.downloads)) parts.push(`downloads=${portResult.downloads.length}`);
        if (typeof portResult.message === "string" && portResult.message.trim())
          parts.push(redact(portResult.message.trim()).slice(0, 120));
        return parts.length > 0 ? parts.join(", ") : undefined;
      })();
      if (portResult?.ok === false) {
        warnings.push(
          `Host capability port "${action.port}" reported not ready/failed${portSummary ? ` (${portSummary})` : ""}. Perform the required page action first before calling this port again.`,
        );
      }
      history.push({
        stepIndex,
        action: `port:${action.port}`,
        outcome: portResult?.ok === false ? "not_ready" : "completed",
        ...(portSummary ? { detail: portSummary } : {}),
      });
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: action.kind,
        consequenceClass: "stage",
        gateVerdict: "allowed",
        latencyMs: plannerLatencyMs,
        tokenUsage,
        detail: portSummary ? `port:${action.port} (${portSummary})` : `port:${action.port}`,
      });
      stepIndex++;
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    if (action.kind === "go_back") {
      if (typeof transport.goBack !== "function") {
        warnings.push("Browser transport does not support go_back.");
        stagnantSteps++;
        stepIndex++;
        return { status: "continue", phase: "verifying", stepIndex, state: getState() };
      }
      const goBackNarration = calmActionNarration("go_back", "");
      await emitGuidance({
        narration: goBackNarration,
        actionKind: "go_back",
        actionTag: calmActionTag("go_back"),
        tone: "active",
      });
      await transport.goBack();
      const { snapshot: after, sanitized: afterSan } = await observePage();
      const urlChanged = after.url !== snapshot.url;
      const domChanged =
        after.domRevision !== snapshot.domRevision ||
        afterSan.observation.contentHash !== sanitized.observation.contentHash;
      if (!urlChanged && !domChanged) {
        stagnantSteps++;
        warnings.push(
          "go_back produced no page change (already at the start of browser history or on a single-page view). Do NOT call go_back again — click an in-page navigation link or tab instead.",
        );
      } else {
        stagnantSteps = 0;
      }
      history.push({
        stepIndex,
        action: "go_back",
        outcome: urlChanged || domChanged ? "navigated" : "no_change",
        urlChanged,
        domChanged,
      });
      const telemetryEvent = await emitTelemetry({
        urlOriginPath: after.url,
        domRevision: after.domRevision,
        plannerActionKind: "go_back",
        consequenceClass: "navigate",
        gateVerdict: "allowed",
        urlChanged,
        domChanged,
        latencyMs: plannerLatencyMs,
        tokenUsage,
        narration: goBackNarration,
      });
      stepIndex++;
      if (stagnantSteps >= maxStagnantSteps) {
        phase = "blocked";
        return {
          status: "blocked",
          phase,
          stepIndex,
          reason: `Walkthrough stalled after ${stagnantSteps} consecutive actions with no page change.`,
          telemetryEvent,
          state: getState(),
        };
      }
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    if (action.kind === "dismiss_blocker") {
      const plan = dismissBlockerCommand(snapshot, { preferReject: true });
      if (!plan) {
        stagnantSteps++;
        warnings.push(
          "No automatic reject/close control exists for this blocker. Do NOT call dismiss_blocker again — either click a visible banner button directly (e.g. Manage preferences or Accept) or proceed directly with the page controls.",
        );
        history.push({
          stepIndex,
          action: "dismiss_blocker",
          outcome: "no_auto_dismiss",
        });
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: "dismiss_blocker",
          consequenceClass: "observe",
          gateVerdict: "blocked_policy",
          latencyMs: plannerLatencyMs,
          tokenUsage,
          detail: "no-auto-dismiss-control",
        });
        stepIndex++;
        if (stagnantSteps >= maxStagnantSteps) {
          phase = "blocked";
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason:
              "Walkthrough stalled calling dismiss_blocker with no auto-dismissible blocker.",
            telemetryEvent,
            state: getState(),
          };
        }
        return {
          status: "continue",
          phase: "verifying",
          stepIndex,
          telemetryEvent,
          state: getState(),
        };
      }
      return executeAndVerify({
        beforeSnapshot: snapshot,
        beforeSanitized: sanitized,
        command: plan.command,
        targetElement: plan.element,
        actionKind: "dismiss_blocker",
        consequenceClass: "observe",
        plannerLatencyMs,
        tokenUsage,
        note: action.note,
        reason: action.reason,
      });
    }

    // 6. DOM actions (fill_fields, click, fill, select, scroll, follow)
    if (action.kind === "fill_fields") {
      const execStart = Date.now();
      const resolvedBatch = [];
      const seenSelectors = new Set();
      let refusalReason = null;
      let refusedLabel = null;
      let refusedConsequence = "stage";

      for (const item of action.fields) {
        const el = resolveElement(sanitized, item.ref);
        if (!el) {
          refusalReason = `unknown-ref:${item.ref}`;
          break;
        }
        const label = redact(el.label || el.inferredLabel || item.ref);
        const selKey = el.targetSelector ?? el.id ?? item.ref;
        if (seenSelectors.has(selKey)) {
          refusalReason = `duplicate-ref:${item.ref}`;
          refusedLabel = label;
          break;
        }
        seenSelectors.add(selKey);
        const tag = String(el.tag ?? "").toLowerCase();
        const type = String(el.type ?? "").toLowerCase();
        const role = String(el.role ?? "").toLowerCase();
        const itemAction =
          item.mode === "select" ||
          tag === "select" ||
          ["combobox", "listbox", "radiogroup"].includes(role)
            ? "select"
            : "fill";
        const classifiedItem = classifyElementConsequence(el, {
          action: itemAction,
          hasPaymentCredentialField: sanitized.hasPaymentCredentialField,
        });
        const isForbiddenType =
          tag === "input" &&
          [
            "password",
            "file",
            "submit",
            "button",
            "image",
            "reset",
            "checkbox",
            "radio",
            "hidden",
          ].includes(type);
        const isEditableKind =
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          el.contentEditable === true ||
          ["textbox", "searchbox", "combobox", "listbox", "spinbutton"].includes(role);
        const isReadOnlyDateSelect =
          itemAction === "select" &&
          tag === "input" &&
          (type === "date" ||
            /\b(?:dd\/mm\/yyyy|mm\/dd\/yyyy|yyyy-mm-dd|date|calendar)\b/i.test(
              `${el.placeholder ?? ""} ${el.label ?? ""}`,
            ));
        if (
          el.sensitive ||
          classifiedItem.consequenceClass === "person_only" ||
          classifiedItem.consequenceClass === "commit" ||
          classifiedItem.requiresGrant === true ||
          isForbiddenType
        ) {
          refusalReason = `fill_fields-refused-unsafe:${el.sensitive || classifiedItem.reasons.join(",") || type || classifiedItem.consequenceClass}`;
          refusedLabel = label;
          refusedConsequence = classifiedItem.consequenceClass;
          break;
        }
        if (
          !isEditableKind ||
          el.disabled ||
          (el.readOnly === true && !isReadOnlyDateSelect)
        ) {
          refusalReason = `fill_fields-refused-non-editable:${tag}:${type || role || "control"}`;
          refusedLabel = label;
          break;
        }
        resolvedBatch.push({
          ref: item.ref,
          value: item.value,
          subaction: itemAction,
          element: el,
          label,
        });
      }

      if (refusalReason) {
        warnings.push(
          `Refused fill_fields batch without changing any field (${refusalReason}${refusedLabel ? ` on "${refusedLabel}"` : ""}). Only benign non-sensitive editable form inputs/selects may be batched; use request_handoff for sensitive/file fields and separate clicks for commit actions.`,
        );
        const telemetryEvent = await emitTelemetry({
          plannerActionKind: "fill_fields",
          targetLabel: refusedLabel,
          consequenceClass: refusedConsequence,
          gateVerdict: "blocked_policy",
          latencyMs: plannerLatencyMs + (Date.now() - execStart),
          tokenUsage,
          narration: "Refused unsafe multi-field batch",
          detail: refusalReason,
        });
        stepIndex++;
        stagnantSteps++;
        if (stagnantSteps >= maxStagnantSteps) {
          phase = "blocked";
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason: `Walkthrough blocked after repeated unsafe fill_fields attempts (${refusalReason}).`,
            telemetryEvent,
            state: getState(),
          };
        }
        return {
          status: "continue",
          phase: "verifying",
          stepIndex,
          telemetryEvent,
          state: getState(),
        };
      }

      phase = "acting";
      const beforeUrlPath = stripUrlQuery(snapshot?.url ?? "");
      let curSnap = snapshot;
      let filledCount = 0;
      let batchError = null;
      let anyDomChanged = false;
      let anyUrlChanged = false;
      const filledLabels = [];

      const relocateSafeBatchElement = (snap, entry) => {
        const matches = (Array.isArray(snap?.elements) ? snap.elements : []).filter(
          (el) =>
            el &&
            !el.disabled &&
            !el.sensitive &&
            el.tag === entry.element.tag &&
            (entry.element.targetSelector
              ? el.targetSelector === entry.element.targetSelector
              : el.id === entry.element.id),
        );
        if (matches.length !== 1) return { ok: false, error: `Field "${entry.label}" changed or became unavailable mid-batch.` };
        const freshClass = classifyElementConsequence(matches[0], {
          action: entry.subaction,
          hasPaymentCredentialField: sanitized.hasPaymentCredentialField,
        });
        if (
          freshClass.consequenceClass !== "stage" ||
          freshClass.requiresGrant === true
        ) {
          return { ok: false, error: `Field "${entry.label}" became unsafe mid-batch.` };
        }
        return { ok: true, element: matches[0] };
      };

      for (let i = 0; i < resolvedBatch.length; i++) {
        const entry = resolvedBatch[i];
        let targetEl = entry.element;
        if (i > 0) {
          if (stripUrlQuery(curSnap?.url ?? "") !== beforeUrlPath) {
            anyUrlChanged = true;
            batchError = `Page navigated after filling ${filledCount}/${resolvedBatch.length} fields.`;
            break;
          }
          const located = relocateSafeBatchElement(curSnap, entry);
          if (!located.ok) {
            batchError = located.error;
            break;
          }
          targetEl = located.element;
        }

        await emitGuidance({
          narration: calmActionNarration(entry.subaction, entry.label),
          actionKind: "fill_fields",
          actionTag: calmActionTag(entry.subaction),
          tone: "active",
          targetNodeId: targetEl.id ?? null,
          targetSelector: targetEl.targetSelector ?? null,
          targetLabel: entry.label,
          darkPatternBadge: formatDarkPatternBadge(
            sanitized.observation.darkPatterns,
          ),
        });

        let cmd = buildCommandForElement(curSnap, targetEl, entry.subaction, {
          text: entry.value,
        });
        let execRes;
        let threwErr = null;
        for (let staleAttempt = 0; staleAttempt <= 2; staleAttempt++) {
          try {
            execRes = await transport.execute(cmd);
          } catch (err) {
            threwErr = err;
            break;
          }
          if (execRes?.error?.kind !== "STALE_REF" || staleAttempt === 2) break;
          const freshSnap = await transport.snapshot({ structuredRegions: false });
          if (stripUrlQuery(freshSnap?.url ?? "") !== beforeUrlPath) {
            anyUrlChanged = true;
            break;
          }
          const relocated = relocateSafeBatchElement(freshSnap, entry);
          if (!relocated.ok) break;
          curSnap = freshSnap;
          targetEl = relocated.element;
          cmd = buildCommandForElement(curSnap, targetEl, entry.subaction, {
            text: entry.value,
          });
        }
        if (threwErr) {
          batchError = `Error on "${entry.label}": ${threwErr instanceof Error ? threwErr.message : String(threwErr)}`;
          break;
        }
        if (execRes?.error) {
          batchError = `Refused ${entry.subaction} on "${entry.label}": ${execRes.error.reason ?? execRes.error.message ?? execRes.error.kind}`;
          break;
        }

        // Immediate readback & effectViolation verification per field (also becomes fresh snapshot for next field)
        const verifySnap = await transport.snapshot({ structuredRegions: false });
        if (verifySnap?.effectViolation) {
          phase = "blocked";
          const telemetryEvent = await emitTelemetry({
            plannerActionKind: "fill_fields",
            targetLabel: entry.label,
            consequenceClass: "stage",
            gateVerdict: "blocked_policy",
            readbackVerified: false,
            domChanged: true,
            urlChanged: verifySnap.url !== snapshot.url,
            latencyMs: plannerLatencyMs + (Date.now() - execStart),
            tokenUsage,
            narration: `Stopped — unexpected page side-effect on "${entry.label}"`,
            detail: `effectViolation:${verifySnap.effectViolation}`,
          });
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason: `Unexpected page side-effect (${verifySnap.effectViolation}) while filling "${entry.label}".`,
            telemetryEvent,
            state: getState(),
          };
        }
        if (verifySnap.domRevision !== curSnap.domRevision) anyDomChanged = true;
        if (verifySnap.url !== snapshot.url) anyUrlChanged = true;

        let okReadback = true;
        if (entry.subaction === "fill") {
          if (verifySnap.inputReadback) {
            okReadback = verifySnap.inputReadback.matches === true;
          } else if (targetEl.targetSelector) {
            const afterEl = (verifySnap.elements ?? []).find(
              (el) => el.targetSelector === targetEl.targetSelector,
            );
            okReadback = afterEl
              ? afterEl.hasInput === true || entry.value === ""
              : verifySnap.domRevision !== curSnap.domRevision;
          }
        } else if (targetEl.targetSelector) {
          const afterEl = (verifySnap.elements ?? []).find(
            (el) => el.targetSelector === targetEl.targetSelector,
          );
          okReadback = afterEl
            ? verifySnap.domRevision !== curSnap.domRevision ||
              (afterEl.selectedLabel &&
                afterEl.selectedLabel.toLowerCase() ===
                  String(entry.value ?? "").trim().toLowerCase()) ||
              afterEl.checked === true ||
              afterEl.hasInput === true
            : verifySnap.domRevision !== curSnap.domRevision;
        }
        if (!okReadback) {
          batchError = `Readback verification failed on "${entry.label}" after ${filledCount}/${resolvedBatch.length} fields.`;
          break;
        }
        filledCount++;
        filledLabels.push(entry.label);
        curSnap = verifySnap;
      }

      phase = "verifying";
      const { snapshot: finalSnap, sanitized: finalSan } = await observePage();
      const finalUrlChanged = anyUrlChanged || finalSnap.url !== snapshot.url;
      const finalDomChanged =
        anyDomChanged ||
        finalSnap.domRevision !== snapshot.domRevision ||
        finalSan.observation.contentHash !== sanitized.observation.contentHash;
      const allVerified = batchError === null && filledCount === resolvedBatch.length;
      if (batchError) warnings.push(redact(batchError));
      if (filledCount > 0 || finalDomChanged || finalUrlChanged) {
        stagnantSteps = 0;
      } else {
        stagnantSteps++;
      }
      if (filledCount > 0 && finalDomChanged) {
        const clickPrefix = `${beforeUrlPath}|click|`;
        const followPrefix = `${beforeUrlPath}|follow|`;
        for (const k of [...actionAttempts.keys()]) {
          if (k.startsWith(clickPrefix) || k.startsWith(followPrefix)) {
            actionAttempts.delete(k);
          }
        }
      }
      const batchSummaryTarget = filledLabels.join(", ").slice(0, 120);
      const batchNarration = calmActionNarration("fill_fields", batchSummaryTarget, {
        count: filledCount || resolvedBatch.length,
      });
      const batchCompactReason =
        !action.note &&
        typeof action.reason === "string" &&
        action.reason.trim() &&
        action.reason.trim() !== "Planner step" &&
        !/^Clef (?:selected|filled|batched|updated|handoff) /i.test(action.reason.trim())
          ? redact(normalizeWhitespace(action.reason)).slice(0, 100)
          : undefined;
      history.push({
        stepIndex,
        action: "fill_fields",
        target: batchSummaryTarget,
        targets: filledLabels,
        ...(action.note ? { note: redact(action.note) } : {}),
        ...(batchCompactReason ? { reason: batchCompactReason } : {}),
        outcome: allVerified
          ? `filled:${filledCount}`
          : `partial:${filledCount}/${resolvedBatch.length}`,
        ...(batchError ? { error: redact(batchError) } : {}),
        urlChanged: finalUrlChanged,
        domChanged: finalDomChanged,
        readbackVerified: allVerified,
      });
      const telemetryEvent = await emitTelemetry({
        urlOriginPath: finalSnap.url,
        domRevision: finalSnap.domRevision,
        plannerActionKind: "fill_fields",
        targetLabel: batchSummaryTarget || null,
        consequenceClass: "stage",
        gateVerdict: allVerified ? "allowed" : "blocked_policy",
        readbackVerified: allVerified,
        domChanged: finalDomChanged,
        urlChanged: finalUrlChanged,
        latencyMs: plannerLatencyMs + (Date.now() - execStart),
        tokenUsage,
        narration: batchNarration,
        detail: batchError
          ? `filled ${filledCount}/${resolvedBatch.length}: ${batchError}`
          : `filled ${filledCount}/${resolvedBatch.length} fields`,
      });
      stepIndex++;
      return {
        status: "continue",
        phase,
        stepIndex,
        telemetryEvent,
        state: getState(),
      };
    }

    // Standard single-target DOM actions (click, fill, select, scroll, follow)
    let targetElement = null;
    if (action.kind === "scroll") {
      const requested = action.ref
        ? resolveElement(sanitized, action.ref)
        : null;
      targetElement =
        (requested?.scroll ? requested : null) ??
        (snapshot.elements ?? []).find((el) => el.scroll) ??
        null;
      if (!targetElement) {
        stagnantSteps++;
        warnings.push(
          "No scrollable container found on this page; the page content is already visible.",
        );
        stepIndex++;
        if (stagnantSteps >= maxStagnantSteps) {
          phase = "blocked";
          return {
            status: "blocked",
            phase,
            stepIndex,
            reason: "Walkthrough stalled attempting to scroll a non-scrollable page.",
            state: getState(),
          };
        }
        return { status: "continue", phase: "verifying", stepIndex, state: getState() };
      }
      return executeAndVerify({
        beforeSnapshot: snapshot,
        beforeSanitized: sanitized,
        command: buildCommandForElement(snapshot, targetElement, "scroll", {
          direction: action.direction,
        }),
        targetElement,
        actionKind: "scroll",
        consequenceClass: "observe",
        plannerLatencyMs,
        tokenUsage,
        note: action.note,
        reason: action.reason,
      });
    }

    targetElement = resolveElement(sanitized, action.ref);
    if (!targetElement) {
      warnings.push(
        `Unknown control ref "${action.ref}". Choose a ref from the current controls list (e.g. "e0").`,
      );
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: action.kind,
        gateVerdict: "blocked_policy",
        latencyMs: plannerLatencyMs,
        tokenUsage,
        detail: `unknown-ref:${action.ref}`,
      });
      stepIndex++;
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    // Loop / repeated ineffective action fence
    const attemptKey = `${stripUrlQuery(currentUrl)}|${action.kind}|${targetElement.targetSelector ?? targetElement.id}|${action.kind === "fill" || action.kind === "select" ? action.text : ""}`;
    const attempts = actionAttempts.get(attemptKey) ?? 0;
    if (attempts >= maxRepeatedActionAttempts) {
      warnings.push(
        `Blocked repeating "${action.kind}" on "${redact(targetElement.label || "")}" (already tried ${attempts} times). Try a different approach, scroll, or ask the user.`,
      );
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: action.kind,
        targetLabel: targetElement.label ?? null,
        gateVerdict: "blocked_loop",
        latencyMs: plannerLatencyMs,
        tokenUsage,
        detail: "repeated-action-fence",
      });
      stepIndex++;
      stagnantSteps++;
      if (stagnantSteps >= maxStagnantSteps) {
        phase = "blocked";
        return {
          status: "blocked",
          phase,
          stepIndex,
          reason: "Loop fence triggered after repeated ineffective actions.",
          telemetryEvent,
          state: getState(),
        };
      }
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    // Origin check on follow and click over links carrying an href
    if ((action.kind === "follow" || action.kind === "click") && targetElement.href) {
      const originAllowed = isOriginAllowed(targetElement.href, {
        currentOrigin: currentUrl ? new URL(currentUrl).origin : undefined,
        allowedOrigins: [...allowedOrigins],
        allowSameSiteSubdomains,
      });
      if (!originAllowed) {
        const destOrigin = (() => {
          try {
            return new URL(targetElement.href).origin;
          } catch {
            return "";
          }
        })();
        return pauseForHandoff(
          {
            kind: "NeedsUntrustedOriginApproval",
            summary: `This link goes to a different website (${destOrigin}). Approve before navigating.`,
            targetOrigin: destOrigin,
            targetLabel: redact(targetElement.label ?? ""),
          },
          null,
          {
            plannerActionKind: action.kind,
            targetLabel: targetElement.label ?? null,
            consequenceClass: "commit",
            latencyMs: plannerLatencyMs,
            tokenUsage,
          },
        );
      }
    }

    // Deterministic safety & dark-pattern policy gate
    const classified = classifyElementConsequence(targetElement, {
      action: action.kind,
      hasPaymentCredentialField: sanitized.hasPaymentCredentialField,
    });

    if (classified.consequenceClass === "person_only") {
      return pauseForHandoff(
        {
          kind: classified.handoffKind ?? "NeedsPrivateSignIn",
          summary: `The control "${redact(targetElement.label || targetElement.inferredLabel || "sensitive field")}" requires direct user input.`,
          targetSelector: targetElement.targetSelector ?? null,
          ...(targetElement.fileInput ? { fileInput: targetElement.fileInput } : {}),
        },
        null,
        {
          plannerActionKind: action.kind,
          targetLabel: targetElement.label ?? null,
          consequenceClass: "person_only",
          latencyMs: plannerLatencyMs,
          tokenUsage,
        },
      );
    }

    // Prevent clicking Sponsored listings unless goal explicitly requests sponsored/ads
    const targetShortRef = sanitized.rawIdToShortRef.get(
      targetElement.id ?? targetElement.selector,
    );
    const goalAllowsSponsored = goalMentions(
      goal,
      /\b(?:sponsored|ad|advertisement)\b/i,
    );
    const sponsoredHit = !goalAllowsSponsored
      ? sanitized.observation.darkPatterns.find(
          (dp) =>
            dp.kind === "sponsored-listing" && dp.ref === targetShortRef,
        ) ??
        (() => {
          const card = sanitized.observation.cards.find(
            (c) =>
              Array.isArray(c.darkPatterns) &&
              c.darkPatterns.includes("sponsored-listing") &&
              Array.isArray(c.actionRefs) &&
              c.actionRefs.includes(targetShortRef),
          );
          return card ? { label: card.heading ?? targetElement.label ?? "" } : null;
        })()
      : null;
    if (sponsoredHit && (action.kind === "click" || action.kind === "follow")) {
      warnings.push(
        `Blocked clicking a Sponsored listing ("${sponsoredHit.label ?? ""}"). Choose a non-sponsored organic result instead.`,
      );
      const telemetryEvent = await emitTelemetry({
        plannerActionKind: action.kind,
        targetLabel: targetElement.label ?? null,
        consequenceClass: classified.consequenceClass,
        gateVerdict: "blocked_policy",
        latencyMs: plannerLatencyMs,
        tokenUsage,
        detail: "dark-pattern:sponsored-listing",
      });
      stepIndex++;
      return { status: "continue", phase: "verifying", stepIndex, telemetryEvent, state: getState() };
    }

    const command = buildCommandForElement(snapshot, targetElement, action.kind, {
      ...(action.kind === "fill" || action.kind === "select"
        ? { text: action.text }
        : {}),
    });

    // Irreversible commit gate: ALWAYS require explicit commitGrant or human completion
    if (classified.consequenceClass === "commit" && requireApprovalForCommit) {
      const reviewDetails = {
        actionKind: action.kind,
        targetLabel: redact(
          targetElement.label || targetElement.inferredLabel || "",
        ),
        targetSelector: targetElement.targetSelector ?? null,
        urlOriginPath: stripUrlQuery(currentUrl),
        pageHeading: sanitized.observation.pageHeading,
        reasons: classified.reasons,
        darkPatterns: sanitized.observation.darkPatterns,
        plannerReason: redact(action.reason),
      };
      if (typeof ports.issueCommitGrant === "function") {
        const grantReply = await ports.issueCommitGrant(reviewDetails);
        if (grantReply?.approved && grantReply.commitGrant) {
          actionAttempts.set(attemptKey, attempts + 1);
          return executeAndVerify({
            beforeSnapshot: snapshot,
            beforeSanitized: sanitized,
            command,
            targetElement,
            actionKind: action.kind,
            consequenceClass: "commit",
            plannerLatencyMs,
            tokenUsage,
            commitGrant: grantReply.commitGrant,
            attemptKey,
            note: action.note,
            reason: action.reason,
          });
        }
        if (grantReply?.humanCompleted === true) {
          commitCompleted = true;
          await observePage();
          stepIndex++;
          return { status: "continue", phase: "verifying", stepIndex, state: getState() };
        }
      }
      return pauseForHandoff(
        {
          kind: "NeedsCommitApproval",
          summary: `Please review and approve "${reviewDetails.targetLabel || "this final action"}" before proceeding.`,
          details: reviewDetails,
        },
        { command, targetElement, actionKind: action.kind },
        {
          plannerActionKind: action.kind,
          targetLabel: reviewDetails.targetLabel,
          consequenceClass: "commit",
          latencyMs: plannerLatencyMs,
          tokenUsage,
        },
      );
    }

    actionAttempts.set(attemptKey, attempts + 1);
    return executeAndVerify({
      beforeSnapshot: snapshot,
      beforeSanitized: sanitized,
      command,
      targetElement,
      actionKind: action.kind,
      consequenceClass: classified.consequenceClass,
      plannerLatencyMs,
      tokenUsage,
      attemptKey,
      note: action.note,
      reason: action.reason,
    });
  }

  async function run() {
    while (true) {
      const outcome = await step();
      if (outcome.status === "continue") continue;
      if (
        outcome.status === "paused" &&
        typeof ports.onHandoff === "function"
      ) {
        const resolution = await ports.onHandoff(outcome.handoff);
        if (!resolution || resolution.kind === "pause") return outcome;
        const resumed = await resume(resolution);
        if (resumed.status === "continue") continue;
        return resumed;
      }
      return outcome;
    }
  }

  function getState() {
    return {
      runId,
      phase,
      stepIndex,
      maxSteps,
      stagnantSteps,
      urlOriginPath: stripUrlQuery(lastSnapshot?.url ?? ""),
      pendingHandoff,
      history: [...history],
      memoryNotes: [...memoryNotes],
      allowedOrigins: [...allowedOrigins],
      cumulativeUsage: { ...cumulativeUsage },
      model: lastModel,
    };
  }

  function getUsageSummary() {
    return {
      model: lastModel,
      promptTokens: cumulativeUsage.promptTokens,
      completionTokens: cumulativeUsage.completionTokens,
      totalTokens: cumulativeUsage.totalTokens,
      plannerCalls,
      steps: stepIndex,
    };
  }

  return {
    step,
    resume,
    run,
    getState,
    getUsageSummary,
    getTelemetry: () => [...telemetry],
    getTelemetryJsonl: () => formatTelemetryJsonl(telemetry, redactSecrets),
  };
}

const TRANSIENT_NAV_STATUSES = new Set([502, 503, 504]);
const isTransientNavError = (error) =>
  /ERR_CONNECTION_RESET|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE|ERR_ABORTED|ECONNRESET|ETIMEDOUT|Target frame was detached|Frame was detached/i.test(
    error instanceof Error ? error.message : String(error),
  );

/**
 * Lightweight transport wrapping any Playwright-compatible `Page` object so
 * upstream Eliza and CLI runners can drive `pageCommand` + `createWalkthroughEngine`
 * directly without duplicating Playwright glue. Supports opt-in closed-Shadow-DOM
 * senior visual guidance (`visualGuidance`) and transient 502/503/504 recovery.
 */
export function createPlaywrightWalkthroughTransport(
  page,
  {
    allowedOrigins = [],
    allowSameSiteSubdomains = false,
    allowNewTabFollow = true,
    maxConsequence = "stage",
    useTaskPolicy = true,
    settleMs = 150,
    networkIdleTimeoutMs = 3000,
    networkQuietMs = 250,
    navigationRetries = 2,
    visualGuidance = false,
    actionPauseMs,
    completePauseMs,
  } = {},
) {
  const pageCommandSource = pageCommand.toString();
  const vg = normalizeVisualGuidance(visualGuidance);
  if (typeof actionPauseMs === "number" && vg.enabled) {
    vg.actionPauseMs = Math.max(0, actionPauseMs);
  }
  if (typeof completePauseMs === "number" && vg.enabled) {
    vg.completePauseMs = Math.max(0, completePauseMs);
  }
  const hudSource = vg.enabled ? walkthroughGuidanceHud.toString() : null;
  let seq = 0;

  // Track live in-flight fetch/xhr/document requests directly because Playwright's
  // waitForLoadState("networkidle") resolves in 0ms on SPAs after initial load.
  const trackedTypes = new Set(["fetch", "xhr", "document"]);
  const inFlight = new Set();
  let networkActivitySeq = 0;
  let lastNetworkChangeAt = Date.now();
  let lastMainDocFailure = null;
  let transientReloadAttempts = 0;
  const trackRequests = typeof page.on === "function";
  const isTrackedReq = (req) => {
    try {
      const kind = typeof req?.resourceType === "function" ? req.resourceType() : "";
      return !kind || trackedTypes.has(kind);
    } catch {
      return true;
    }
  };
  const onReqStart = (req) => {
    if (!isTrackedReq(req)) return;
    inFlight.add(req);
    networkActivitySeq++;
    lastNetworkChangeAt = Date.now();
  };
  const onReqEnd = (req) => {
    if (!inFlight.delete(req)) return;
    lastNetworkChangeAt = Date.now();
  };
  const onResponse = (res) => {
    try {
      const req = typeof res?.request === "function" ? res.request() : null;
      const isNav =
        typeof req?.isNavigationRequest === "function"
          ? req.isNavigationRequest()
          : typeof req?.resourceType === "function" && req.resourceType() === "document";
      if (!isNav) return;
      const status = typeof res?.status === "function" ? res.status() : 200;
      const method = typeof req?.method === "function" ? String(req.method()).toUpperCase() : "GET";
      if (TRANSIENT_NAV_STATUSES.has(status) && method === "GET") {
        lastMainDocFailure = { status, url: typeof res?.url === "function" ? res.url() : page.url(), at: Date.now() };
      } else if (status >= 200 && status < 400) {
        lastMainDocFailure = null;
        transientReloadAttempts = 0;
      }
    } catch {}
  };
  if (trackRequests) {
    page.on("request", onReqStart);
    page.on("requestfinished", onReqEnd);
    page.on("requestfailed", onReqEnd);
    page.on("response", onResponse);
  }

  let disposed = false;
  let cdpSession = null;
  let cdpInitPromise = null;
  let cdpUnavailable = false;
  let isolatedWorld = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (trackRequests && typeof page.off === "function") {
      page.off("request", onReqStart);
      page.off("requestfinished", onReqEnd);
      page.off("requestfailed", onReqEnd);
      page.off("response", onResponse);
    }
    if (typeof page.off === "function") {
      page.off("close", dispose);
    }
    inFlight.clear();
    isolatedWorld = null;
    if (cdpSession) {
      const session = cdpSession;
      cdpSession = null;
      void session.detach().catch(() => {});
    }
  };
  if (typeof page.once === "function") {
    page.once("close", dispose);
  }

  const getCdpSession = async () => {
    if (disposed || cdpUnavailable) return null;
    if (cdpSession) return cdpSession;
    if (!cdpInitPromise) {
      cdpInitPromise = (async () => {
        try {
          const ctx = typeof page.context === "function" ? page.context() : null;
          if (!ctx || typeof ctx.newCDPSession !== "function") {
            cdpUnavailable = true;
            return null;
          }
          const session = await ctx.newCDPSession(page);
          if (disposed) {
            await session.detach().catch(() => {});
            return null;
          }
          cdpSession = session;
          return session;
        } catch {
          cdpUnavailable = true;
          return null;
        }
      })();
    }
    return cdpInitPromise;
  };

  const isContextDestroyed = (error) =>
    /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Target frame was detached|Frame was detached/i.test(
      error instanceof Error ? error.message : String(error),
    );

  const ensureIsolatedWorld = async (session) => {
    const { frameTree } = await session.send("Page.getFrameTree");
    const frame = frameTree?.frame;
    if (!frame?.id) {
      throw new Error("CDP Page.getFrameTree returned no main frame");
    }
    if (isolatedWorld && isolatedWorld.loaderId === frame.loaderId) {
      return isolatedWorld.contextId;
    }
    const { executionContextId } = await session.send(
      "Page.createIsolatedWorld",
      {
        frameId: frame.id,
        worldName: "eliza-walkthrough-isolated",
      },
    );
    const hudSetup = hudSource
      ? `; globalThis.__elizaWalkthroughHudFnV1 = (${hudSource})`
      : "";
    const initResult = await session.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression: `globalThis.__elizaPageCommandFnV1 = (${pageCommandSource})${hudSetup}; true`,
      returnByValue: true,
    });
    if (initResult?.exceptionDetails) {
      const desc =
        initResult.exceptionDetails.exception?.description ||
        initResult.exceptionDetails.text ||
        "Failed to initialize isolated world";
      throw new Error(desc);
    }
    isolatedWorld = { loaderId: frame.loaderId, contextId: executionContextId };
    return executionContextId;
  };

  const evalInIsolatedWorld = async (session, command, snapshotId) => {
    const runOnce = async () => {
      const contextId = await ensureIsolatedWorld(session);
      const expression = `globalThis.__elizaPageCommandFnV1(${JSON.stringify(command)}, ${JSON.stringify(snapshotId)}, ${command?.validateOnly === true ? "true" : "false"})`;
      const evalResult = await session.send("Runtime.evaluate", {
        contextId,
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (evalResult?.exceptionDetails) {
        const desc =
          evalResult.exceptionDetails.exception?.description ||
          evalResult.exceptionDetails.text ||
          "Isolated world evaluation failed";
        throw new Error(desc);
      }
      return evalResult?.result?.value;
    };
    try {
      return await runOnce();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/__elizaPageCommandFnV1/.test(msg)) {
        isolatedWorld = null;
        return await runOnce();
      }
      if (isContextDestroyed(error)) {
        isolatedWorld = null;
      }
      throw error;
    }
  };

  const evalHudInPage = async (request) => {
    if (!hudSource || disposed) return null;
    const session = await getCdpSession();
    if (session) {
      try {
        const contextId = await ensureIsolatedWorld(session);
        const evalResult = await session.send("Runtime.evaluate", {
          contextId,
          expression: `globalThis.__elizaWalkthroughHudFnV1(${JSON.stringify(request)})`,
          returnByValue: true,
        });
        return evalResult?.result?.value ?? null;
      } catch (error) {
        if (isContextDestroyed(error)) isolatedWorld = null;
        return null;
      }
    }
    try {
      return await page.evaluate(
        ([source, req]) => {
          const fn = new Function(`return (${source});`)();
          return fn(req);
        },
        [hudSource, request],
      );
    } catch {
      return null;
    }
  };

  const evalInPage = async (command, snapshotId) => {
    const session = await getCdpSession();
    if (session) {
      return evalInIsolatedWorld(session, command, snapshotId);
    }
    return page.evaluate(
      ([source, cmd, snapId]) => {
        const fn = new Function(`return (${source});`)();
        return fn(cmd, snapId, cmd?.validateOnly === true);
      },
      [pageCommandSource, command, snapshotId],
    );
  };

  const pauseMs = async (ms) => {
    if (ms <= 0) return;
    if (typeof page.waitForTimeout === "function") await page.waitForTimeout(ms);
    else await new Promise((resolve) => setTimeout(resolve, ms));
  };

  const waitForNetworkQuiet = async (activityBefore) => {
    if (!trackRequests || networkIdleTimeoutMs <= 0) return;
    const deadline = Date.now() + networkIdleTimeoutMs;
    // Brief grace window so async React/SPA effects can initiate fetch() after click.
    if (inFlight.size === 0 && networkActivitySeq === activityBefore) {
      await pauseMs(Math.min(60, networkIdleTimeoutMs));
    }
    if (inFlight.size === 0 && networkActivitySeq === activityBefore) return;
    while (Date.now() < deadline) {
      if (
        inFlight.size === 0 &&
        Date.now() - lastNetworkChangeAt >= networkQuietMs
      ) {
        return;
      }
      await pauseMs(Math.min(50, Math.max(10, deadline - Date.now())));
    }
  };

  const waitLoaded = async (
    waitNetworkIdle = false,
    activityBefore = networkActivitySeq,
    urlBefore = null,
  ) => {
    if (typeof page.waitForLoadState === "function") {
      await page
        .waitForLoadState("domcontentloaded", { timeout: 10_000 })
        .catch(() => {});
      if (waitNetworkIdle && networkIdleTimeoutMs > 0) {
        await page
          .waitForLoadState("networkidle", {
            timeout: Math.min(1000, networkIdleTimeoutMs),
          })
          .catch(() => {});
      }
    }
    if (waitNetworkIdle) {
      await waitForNetworkQuiet(activityBefore);
      if (
        urlBefore &&
        page.url() !== urlBefore &&
        typeof page.waitForLoadState === "function"
      ) {
        await page
          .waitForLoadState("domcontentloaded", { timeout: 10_000 })
          .catch(() => {});
        await waitForNetworkQuiet(networkActivitySeq);
      }
    }
  };

  const isClickedElementPendingInIsolatedWorld = async (selector) => {
    if (!selector || disposed || !cdpSession) return false;
    try {
      const contextId = await ensureIsolatedWorld(cdpSession);
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        if (el.disabled === true) return true;
        if (el.getAttribute && (el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-busy") === "true")) return true;
        const txt = String(el.textContent || "").trim();
        return /\\b(?:redirecting|loading|signing in|please wait|processing)\\b/i.test(txt);
      })()`;
      const res = await cdpSession.send("Runtime.evaluate", {
        contextId,
        expression: expr,
        returnByValue: true,
      });
      return res?.result?.value === true;
    } catch (error) {
      if (isContextDestroyed(error)) isolatedWorld = null;
      return false;
    }
  };

  const waitForAsyncRedirectIfPending = async (selector, urlBefore) => {
    if (
      !selector ||
      !urlBefore ||
      disposed ||
      !cdpSession ||
      networkIdleTimeoutMs <= 0 ||
      page.url() !== urlBefore
    ) {
      return;
    }
    if (!(await isClickedElementPendingInIsolatedWorld(selector))) return;
    const deadline = Date.now() + Math.min(1800, Math.max(400, networkIdleTimeoutMs));
    while (Date.now() < deadline && !disposed) {
      await pauseMs(80);
      if (page.url() !== urlBefore) {
        await waitLoaded(true, networkActivitySeq, urlBefore);
        return;
      }
      if (inFlight.size > 0) {
        await waitForNetworkQuiet(networkActivitySeq);
        if (page.url() !== urlBefore) {
          await waitLoaded(true, networkActivitySeq, urlBefore);
          return;
        }
      }
      if (!(await isClickedElementPendingInIsolatedWorld(selector))) return;
    }
  };

  const maxNavRetries = Math.max(0, Number.isInteger(navigationRetries) ? navigationRetries : 2);

  return {
    async snapshot(options = {}) {
      // Safe GET-only transient 502/503/504 auto-recovery (never reloads POST responses)
      if (
        lastMainDocFailure &&
        transientReloadAttempts < maxNavRetries &&
        typeof page.reload === "function" &&
        Date.now() - lastMainDocFailure.at < 15_000
      ) {
        transientReloadAttempts++;
        lastMainDocFailure = null;
        isolatedWorld = null;
        await pauseMs(250 * transientReloadAttempts);
        const activityBefore = networkActivitySeq;
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await waitLoaded(true, activityBefore);
      }
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        await waitLoaded(attempt > 0 || inFlight.size > 0);
        const snapshotId = `pw-${Date.now()}-${++seq}`;
        try {
          const result = await evalInPage(
            {
              subaction: "snapshot",
              structuredRegions: options.structuredRegions !== false,
              ...(options.statementRegions === true
                ? { statementRegions: true }
                : {}),
              ...(options.taskPolicy ? { taskPolicy: options.taskPolicy } : {}),
            },
            snapshotId,
          );
          return { ...result, snapshotId };
        } catch (error) {
          lastError = error;
          if (!isContextDestroyed(error) || attempt === 2) throw error;
          if (settleMs > 0) await pauseMs(settleMs);
        }
      }
      throw lastError;
    },
    async execute(command) {
      const origin = new URL(page.url()).origin;
      const permission =
        command.subaction === "fill" &&
        command.protectedValueKind === "verification-code"
          ? "fill-code"
          : command.subaction;
      const hasSelectorTarget =
        typeof command.expectedSelector === "string" &&
        command.expectedSelector.length > 0;
      const hasNodeTarget =
        command.nodeId !== undefined &&
        command.nodeId !== null &&
        typeof command.snapshotId === "string" &&
        command.snapshotId.length > 0;
      const taskPolicy =
        command.taskPolicy ??
        (useTaskPolicy && (hasSelectorTarget || hasNodeTarget)
          ? {
              origin,
              allowedOrigins: [...new Set([origin, ...allowedOrigins])],
              allowSameSiteSubdomains,
              allowNewTabFollow,
              maxConsequence,
              expiresAt: Date.now() + 60_000,
              guidanceScope: String(seq),
              ...(hasSelectorTarget
                ? {
                    expectedSelector: command.expectedSelector,
                    targets: [
                      { selector: command.expectedSelector, action: permission },
                    ],
                  }
                : {
                    targets: [
                      {
                        nodeId: String(command.nodeId),
                        snapshotId: command.snapshotId,
                        action: permission,
                      },
                    ],
                  }),
              ...(command.commitGrant
                ? { commitGrant: command.commitGrant }
                : {}),
            }
          : undefined);
      const urlBefore = page.url();
      const activityBefore = networkActivitySeq;
      let result;
      let downloaded = false;
      const onDownload = () => {
        downloaded = true;
      };
      const listenDownload =
        command.validateOnly !== true &&
        typeof page.once === "function" &&
        typeof page.off === "function";
      if (listenDownload) page.once("download", onDownload);
      try {
        try {
          result = await evalInPage(
            {
              ...command,
              ...(taskPolicy ? { taskPolicy } : {}),
            },
            null,
          );
        } catch (error) {
          if (
            command.validateOnly !== true &&
            isContextDestroyed(error) &&
            !(typeof page.isClosed === "function" && page.isClosed())
          ) {
            await waitLoaded(true, activityBefore, urlBefore);
            if (settleMs > 0) await pauseMs(settleMs);
            return {
              dispatched: true,
              completed: false,
              requiresReadback: true,
              navigated: true,
              ...(downloaded ? { downloaded: true } : {}),
            };
          }
          throw error;
        }
        if (command.validateOnly === true) return result;
        if (!result?.error) {
          const shouldWaitIdle = ["click", "follow", "select"].includes(
            command.subaction,
          );
          await waitLoaded(shouldWaitIdle, activityBefore, urlBefore);
          if (command.subaction === "click" && command.expectedSelector) {
            await waitForAsyncRedirectIfPending(command.expectedSelector, urlBefore);
          }
          if (settleMs > 0) await pauseMs(settleMs);
        }
        return downloaded && result && typeof result === "object"
          ? { ...result, downloaded: true }
          : result;
      } finally {
        if (listenDownload) page.off("download", onDownload);
      }
    },
    async navigate(url) {
      let lastErr;
      for (let attempt = 0; attempt <= maxNavRetries; attempt++) {
        isolatedWorld = null;
        lastMainDocFailure = null;
        const activityBefore = networkActivitySeq;
        try {
          const response = await page.goto(url, { waitUntil: "domcontentloaded" });
          const status =
            typeof response?.status === "function" ? response.status() : 200;
          if (TRANSIENT_NAV_STATUSES.has(status) && attempt < maxNavRetries) {
            await pauseMs(250 * (attempt + 1));
            continue;
          }
          await waitLoaded(true, activityBefore);
          return;
        } catch (error) {
          lastErr = error;
          if (!isTransientNavError(error) || attempt >= maxNavRetries) throw error;
          await pauseMs(250 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
    },
    async goBack() {
      let lastErr;
      for (let attempt = 0; attempt <= maxNavRetries; attempt++) {
        isolatedWorld = null;
        lastMainDocFailure = null;
        const activityBefore = networkActivitySeq;
        try {
          const response = await page.goBack({ waitUntil: "domcontentloaded" });
          const status =
            typeof response?.status === "function" ? response.status() : 200;
          if (TRANSIENT_NAV_STATUSES.has(status) && attempt < maxNavRetries) {
            await pauseMs(250 * (attempt + 1));
            continue;
          }
          await waitLoaded(true, activityBefore);
          return;
        } catch (error) {
          lastErr = error;
          if (!isTransientNavError(error) || attempt >= maxNavRetries) throw error;
          await pauseMs(250 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
    },
    ...(vg.enabled
      ? {
          async showGuidance(cue) {
            const safeCue = {
              kind: "show",
              assistantName: vg.assistantName,
              goalSummary: redactSensitiveText(
                vg.goalSummary || cue?.goalSummary || "",
                vg.redactSecrets,
              ),
              stepIndex: cue?.stepIndex ?? 0,
              maxSteps: cue?.maxSteps,
              narration: redactSensitiveText(
                cue?.narration || "",
                vg.redactSecrets,
              ),
              actionTag: cue?.actionTag,
              statusBadge: cue?.statusBadge,
              darkPatternBadge: cue?.darkPatternBadge
                ? redactSensitiveText(cue.darkPatternBadge, vg.redactSecrets)
                : undefined,
              tone: cue?.tone ?? "active",
              position: vg.position,
              showHud: vg.showHud,
              showHighlightRing: vg.showHighlightRing,
              targetNodeId: cue?.targetNodeId ?? null,
              targetSelector: cue?.targetSelector ?? null,
              ripple: cue?.ripple === true,
            };
            await evalHudInPage(safeCue);
            const wait =
              typeof cue?.pauseMs === "number"
                ? cue.pauseMs
                : cue?.phase === "completed" || cue?.phase === "blocked" || cue?.phase === "failed"
                  ? vg.completePauseMs
                  : vg.actionPauseMs;
            if (wait > 0) await pauseMs(wait);
          },
          async hideGuidance() {
            await evalHudInPage({ kind: "hide" });
          },
        }
      : {}),
    dispose,
  };
}
