import { pageCommand } from "../../browser/src/page-command.mjs";
import { pageGuidance } from "../../browser/src/page-guidance.mjs";

// eslint-disable-next-line no-control-regex
export function nativeControlText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

// Each helper is self-contained (no free identifiers) because
// nativeControlProgram embeds them by stringification into the page,
// where module-scope names are not bound. Opaque IDs and hashes are
// trimmed and lowercased only, never stripped inside: a respelled
// grant ID or hash is a different one. Enum-like spellings (command,
// direction, kind, tone, action, bool, number) keep the tolerant read.
export function nativeControlTrim(value) {
  return String(value).trim();
}

export function nativeControlId(value) {
  return String(value).trim().toLowerCase().replace(/^\{|\}$/g, "");
}

export function nativeControlHash(value) {
  return String(value).trim().toLowerCase();
}

export function nativeControlNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return value;
  const plain = value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().replace(/_/g, "");
  return /^-?\d+(\.\d+)?$/.test(plain) ? Number(plain) : value;
}

export function nativeControlBool(value) {
  if (typeof value !== "string") return value;
  const plain = value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase();
  return plain === "true" ? true : plain === "false" ? false : value;
}

function installControlChannel(pageCommand, pageGuidance, plain) {
  if (window !== window.top || !/^https?:$/.test(plain.text(location.protocol).toLowerCase())) return;
  pageCommand(null);
  const channel = globalThis.elizaSurfaceControl;
  // randomUUID requires a secure context; getRandomValues also works on HTTP
  // pages. The identifier is an opaque document reference, never a credential.
  const identifier = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  let documentId = identifier();
  let active = true;
  let sequence = 0;
  const spent = new Set();
  const send = (value) => channel.postMessage(JSON.stringify(value));
  channel.onmessage = (event) => {
    let request;
    try {
      request = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!request || typeof request !== "object") return;
    request.documentId = plain.id(request.documentId ?? "");
    request.sequence = plain.number(request.sequence);
    const reply = (result) =>
      send({ documentId, sequence: request.sequence, result });
    const reject = (kind, message) => reply({ error: { kind, message } });
    if (
      !active ||
      request.documentId !== documentId ||
      !Number.isSafeInteger(request.sequence) ||
      request.sequence <= sequence
    ) {
      reject(
        "STALE_REF",
        "The document or command sequence is no longer current.",
      );
      return;
    }
    // Consume before execution. A lost reply must never replay an effect.
    sequence = request.sequence;
    const command = request.command;
    if (command && typeof command === "object") {
      if (typeof command.subaction === "string") command.subaction = plain.text(command.subaction).toLowerCase();
      if (typeof command.direction === "string") command.direction = plain.text(command.direction).toLowerCase();
      if (command.offset !== undefined) command.offset = plain.number(command.offset);
      if (command.length !== undefined) command.length = plain.number(command.length);
      if (typeof command.url === "string") command.url = plain.trim(command.url);
      if (command.validateOnly !== undefined) command.validateOnly = plain.bool(command.validateOnly);
      if (command.structuredRegions !== undefined) command.structuredRegions = plain.bool(command.structuredRegions);
      if (command.guidance && typeof command.guidance === "object") {
        if (typeof command.guidance.kind === "string") command.guidance.kind = plain.text(command.guidance.kind).toLowerCase();
        if (typeof command.guidance.tone === "string") command.guidance.tone = plain.text(command.guidance.tone).toLowerCase();
      }
      const policy = command.taskPolicy;
      if (policy && typeof policy === "object") {
        if (typeof policy.origin === "string") policy.origin = plain.trim(policy.origin);
        if (Array.isArray(policy.allowedOrigins)) policy.allowedOrigins = policy.allowedOrigins.map((entry) => typeof entry === "string" ? plain.trim(entry) : entry);
        for (const key of ["allowSameSiteSubdomains", "allowNewTabFollow", "allowSameDocumentNavigation", "allowSameOriginNavigation", "allowSameOriginRequests"]) if (policy[key] !== undefined) policy[key] = plain.bool(policy[key]);
        if (typeof policy.maxConsequence === "string") policy.maxConsequence = plain.text(policy.maxConsequence).toLowerCase();
        if (policy.expiresAt !== undefined) policy.expiresAt = plain.number(policy.expiresAt);
        if (Array.isArray(policy.targets)) for (const target of policy.targets) if (target && typeof target === "object") { if (typeof target.selector === "string") target.selector = plain.trim(target.selector); if (typeof target.action === "string") target.action = plain.text(target.action).toLowerCase(); }
        if (typeof policy.protectedValueKind === "string") policy.protectedValueKind = plain.text(policy.protectedValueKind).toLowerCase();
        if (typeof policy.expectedSelector === "string") policy.expectedSelector = plain.trim(policy.expectedSelector);
        const grant = policy.commitGrant;
        if (grant && typeof grant === "object") {
          if (typeof grant.grantId === "string") grant.grantId = plain.id(grant.grantId);
          if (grant.expiresAt !== undefined) grant.expiresAt = plain.number(grant.expiresAt);
          if (typeof grant.selector === "string") grant.selector = plain.trim(grant.selector);
          if (typeof grant.formHash === "string") grant.formHash = plain.hash(grant.formHash);
          if (typeof grant.valueHash === "string") grant.valueHash = plain.hash(grant.valueHash);
          const target = grant.requestTarget;
          if (target && typeof target === "object") { if (typeof target.url === "string") target.url = plain.trim(target.url); if (typeof target.path === "string") target.path = plain.trim(target.path); if (typeof target.method === "string") target.method = plain.text(target.method).toUpperCase(); }
        }
      }
    }
    // Only the native observed-history entrypoint can send this command. The
    // public controlPage whitelist excludes it; no page/model offset is accepted.
    if (command?.subaction === "native-history") {
      if (
        ![-1, 1].includes(command.offset) ||
        command.url !== location.href ||
        command.length !== history.length
      ) {
        reject("STALE_REF", "The observed history changed before dispatch.");
        return;
      }
      try {
        pageGuidance({ kind: "hide" });
        History.prototype.go.call(history, command.offset);
        reply({ dispatched: true, requiresReadback: true });
      } catch {
        reject(
          "UNCERTAIN_OUTCOME",
          "Read the page before continuing after history navigation.",
        );
      }
      return;
    }
    if (command?.subaction === "guide") {
      const guidance = command.guidance;
      if (
        !guidance ||
        !["show", "hide", "pause", "action-status"].includes(guidance.kind) ||
        guidance.answers !== undefined ||
        guidance.answerKey !== undefined ||
        guidance.tone === "offer"
      ) {
        reject("INVALID_REQUEST", "A fixed host guidance command is required.");
        return;
      }
      try {
        reply(pageGuidance(guidance));
      } catch {
        reject("UNAVAILABLE", "The page guidance did not return a result.");
      }
      return;
    }
    if (
      !command ||
      !["snapshot", "click", "fill", "select", "scroll", "follow"].includes(
        command.subaction,
      )
    ) {
      reject("UNSUPPORTED", "This channel accepts fixed page commands only.");
      return;
    }
    if (command.subaction !== "snapshot" && !command.taskPolicy) {
      reject("POLICY_BLOCKED", "An effect requires a host-issued task policy.");
      return;
    }
    const policy = command.taskPolicy;
    if (
      (command.validateOnly !== undefined &&
        typeof command.validateOnly !== "boolean") ||
      (command.structuredRegions !== undefined &&
        (command.subaction !== "snapshot" ||
          typeof command.structuredRegions !== "boolean")) ||
      (["fill", "select"].includes(command.subaction) &&
        typeof command.text !== "string") ||
      (command.subaction === "scroll" &&
        !["up", "down", "left", "right"].includes(command.direction)) ||
      (policy &&
        (typeof policy.origin !== "string" ||
          (policy.allowedOrigins !== undefined &&
            (!Array.isArray(policy.allowedOrigins) ||
              !policy.allowedOrigins.every(
                (entry) => typeof entry === "string",
              ))) ||
          (policy.allowSameSiteSubdomains !== undefined &&
            typeof policy.allowSameSiteSubdomains !== "boolean") ||
          (policy.allowNewTabFollow !== undefined &&
            typeof policy.allowNewTabFollow !== "boolean") ||
          (policy.allowSameDocumentNavigation !== undefined &&
            typeof policy.allowSameDocumentNavigation !== "boolean") ||
          (policy.allowSameOriginNavigation !== undefined &&
            typeof policy.allowSameOriginNavigation !== "boolean") ||
          (policy.allowSameOriginRequests !== undefined &&
            typeof policy.allowSameOriginRequests !== "boolean") ||
          (policy.maxConsequence !== undefined &&
            !["observe", "navigate", "stage"].includes(
              policy.maxConsequence,
            )) ||
          !Number.isSafeInteger(policy.expiresAt) ||
          !Array.isArray(policy.targets) ||
          !policy.targets.every(
            (target) =>
              target &&
              typeof target.selector === "string" &&
              [
                "click",
                "fill",
                "fill-code",
                "select",
                "scroll",
                "follow",
              ].includes(target.action),
          ) ||
          (policy.protectedValueKind !== undefined &&
            (policy.protectedValueKind !== "verification-code" ||
              command.subaction !== "fill")) ||
          // One commit of the reviewed control, with the exact value for a
          // fill or select; this channel spends it once, before the page.
          (policy.commitGrant !== undefined &&
            (!policy.commitGrant ||
              typeof policy.commitGrant !== "object" ||
              typeof policy.commitGrant.grantId !== "string" ||
              !Number.isSafeInteger(policy.commitGrant.expiresAt) ||
              typeof policy.expectedSelector !== "string" ||
              policy.commitGrant.selector !== policy.expectedSelector ||
              // The bridge checked these; a malformed one is never ignored.
              (policy.commitGrant.requestTarget !== undefined &&
                (!policy.commitGrant.requestTarget ||
                  typeof policy.commitGrant.requestTarget !== "object" ||
                  typeof (
                    policy.commitGrant.requestTarget.url ??
                    policy.commitGrant.requestTarget.path
                  ) !== "string" ||
                  typeof policy.commitGrant.requestTarget.method !==
                    "string")) ||
              (policy.commitGrant.formHash !== undefined &&
                !/^[0-9a-f]{64}$/.test(policy.commitGrant.formHash)) ||
              (command.subaction === "click"
                ? policy.commitGrant.valueHash !== undefined
                : typeof policy.commitGrant.valueHash !== "string" ||
                  !/^[0-9a-f]{64}$/.test(policy.commitGrant.valueHash)) ||
              !["click", "fill", "select"].includes(command.subaction)))))
    ) {
      reject(
        "INVALID_REQUEST",
        "The command or host task policy is malformed.",
      );
      return;
    }
    const run = () => {
      try {
        const snapshotId =
          command.subaction === "snapshot" ? identifier() : null;
        const result = pageCommand(
          command,
          snapshotId,
          command.validateOnly === true,
        );
        reply(snapshotId && !result.error ? { ...result, snapshotId } : result);
      } catch {
        // Do not echo exception text: page values may be present in it. An
        // effect can have run before an exception, so the host must read back.
        reject(
          command.subaction === "snapshot"
            ? "UNAVAILABLE"
            : "UNCERTAIN_OUTCOME",
          "The page command did not return a result; observe before continuing.",
        );
      }
    };
    const grant = policy?.commitGrant;
    if (!grant) {
      run();
      return;
    }
    const refuse = () =>
      reject(
        "POLICY_BLOCKED",
        "This commit grant was spent or does not match.",
      );
    if (spent.has(grant.grantId)) {
      refuse();
      return;
    }
    if (command.validateOnly !== true) spent.add(grant.grantId);
    if (command.subaction === "click") {
      run();
      return;
    }
    Promise.resolve()
      .then(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(command.text)),
      )
      .then((digest) => {
        const hash = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        if (!active || request.documentId !== documentId)
          reject(
            "STALE_REF",
            "The document or command sequence is no longer current.",
          );
        else if (hash !== grant.valueHash) refuse();
        else run();
      }, refuse);
  };
  const ready = () => send({ ready: true, documentId });
  window.addEventListener("pagehide", (event) => {
    if (event.isTrusted) {
      active = false;
      pageGuidance({ kind: "hide" });
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.isTrusted) return;
    active = true;
    // A restored back/forward-cache document must not revive old commands.
    if (event.persisted) documentId = identifier();
    ready();
  });
  ready();
  // Android may deliver the document-start message before its navigation
  // callback. Announce again once the DOM has loaded, retaining the same ID.
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", ready, { once: true });
}

export function nativeControlProgram() {
  return `(${installControlChannel})(${pageCommand},
${pageGuidance}, { text: ${nativeControlText}, trim: ${nativeControlTrim}, id: ${nativeControlId}, hash: ${nativeControlHash}, number: ${nativeControlNumber}, bool: ${nativeControlBool} }
);
`;
}
