// spec/os/browser/pageCommands.md, "The current page is reported only when it is selected and at a secure web address"
// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
/** Trusted renderer adapter for the embedded native page, not a website API. */
import { blockerSelectors, pageCommand } from "./page-command.mjs";
import { pageGuidance } from "./page-guidance.mjs";
import { BridgeError } from "./protocol.mjs";
import { createTaskBindings } from "./task-bindings.mjs";
import { createTaskGuidance } from "./task-guidance.mjs";

// eslint-disable-next-line no-control-regex
export function surfaceText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

export function surfaceType(value) {
  return surfaceText(value).toLowerCase().replace(/[\s_]+/g, "-");
}

export function surfaceId(value) {
  // Opaque IDs are trimmed (and UUID case/braces canonicalised) but
  // never stripped inside: a respelled ID is a different ID, so it
  // fails the stale-document check instead of passing as the same.
  const text = String(value).trim();
  const plain = text.startsWith("{") && text.endsWith("}") ? text.slice(1, -1) : text;
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(plain) ? plain.toLowerCase() : plain;
}

export function surfaceMainFrame(value) {
  return value === 0 || (typeof value === "string" && surfaceText(value) === "0");
}

function plainKeys(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const plain = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    const name = surfaceText(key);
    if (Object.hasOwn(plain, name) && plain[name] !== entry)
      throw failure("INVALID_REQUEST", `Duplicate surface field ${name}.`);
    plain[name] = entry;
  }
  return plain;
}

export function surfaceErrorCode(error) {
  const raw = error?.kind && !error.code ? error.kind : error?.code;
  return raw ? surfaceText(raw).toUpperCase().replace(/[\s-]+/g, "_") : undefined;
}

export function plainMessage(raw) {
  const message = plainKeys(raw);
  if (!message || typeof message !== "object") return message;
  if (typeof message.type === "string") message.type = surfaceType(message.type);
  if (message.guidance && typeof message.guidance === "object") {
    message.guidance = plainKeys(message.guidance);
    if (typeof message.guidance.kind === "string") message.guidance.kind = surfaceType(message.guidance.kind);
    if (typeof message.guidance.tone === "string") message.guidance.tone = surfaceType(message.guidance.tone);
  }
  if (message.command && typeof message.command === "object") {
    message.command = plainKeys(message.command);
    if (typeof message.command.subaction === "string") message.command.subaction = surfaceType(message.command.subaction);
    if (typeof message.command.direction === "string") message.command.direction = surfaceType(message.command.direction);
  }
  return message;
}

const parseUrl = (value) => {
  if (typeof value !== "string") return null;
  // A respelled hostname must not be attributed to an origin its
  // actual host does not have: refuse blank-rendering characters
  // anywhere but the trimmed ends instead of stripping them inside.
  const trimmed = value.trim();
  if (surfaceText(trimmed) !== trimmed) return null;
  try {
    const url = new URL(trimmed);
    url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    return url;
  } catch {
    return null;
  }
};
const originText = (value) => {
  const url = parseUrl(value);
  return url ? url.origin : String(value).trim().toLowerCase().replace(/\.$/, "");
};
const validPageId = (id) =>
  typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(surfaceId(id));
const failure = (code, message) =>
  Object.assign(new BridgeError(code, message), { code });
const stale = () =>
  failure("STALE_REF", "The selected page or task changed; observe again.");

/**
 * One account/renderer lifetime. getPage returns the selected native page with
 * an immutable selection lease expressed by isCurrent(). control rechecks that
 * lease at the native boundary. cleanup can only hide/pause annotations, even
 * on parked pages; it must retain native owner/session checks. listPages returns
 * existing surfaces, including parked ones, so absence is never guessed.
 * None of these ports may accept model- or website-supplied authority.
 */
export function createSurfaceTaskHandler({
  getPage,
  listPages,
  control,
  cleanup,
  isCurrent,
}) {
  const bindings = new Map(),
    records = new Map(),
    observations = new Map();
  let retired = false,
    processing = Promise.resolve();
  const alive = () => !retired && isCurrent();
  const api = {
    storage: {
      local: {
        get: async (key) => ({ [key]: records.get(key) }),
        set: async (values) => {
          for (const [key, value] of Object.entries(values))
            records.set(key, structuredClone(value));
        },
      },
    },
    tabs: { query: listPages },
    scripting: {
      executeScript: async ({ target, func, args, world }) => {
        if (
          !alive() ||
          surfaceText(world ?? "").toUpperCase() !== "ISOLATED" ||
          target.frameIds?.length !== 1 ||
          !surfaceMainFrame(target.frameIds[0])
        )
          throw stale();
        const id = typeof target.tabId === "string" ? surfaceId(target.tabId) : target.tabId;
        if (
          func === pageGuidance &&
          ["hide", "pause"].includes(surfaceType(args[0]?.kind ?? ""))
        ) {
          const result = await cleanup(id, surfaceType(args[0].kind));
          if (!alive()) throw stale();
          return [{ result }];
        }
        if (func !== pageGuidance && func !== pageCommand)
          throw failure(
            "UNSUPPORTED",
            "Only fixed native page operations are supported.",
          );
        const observation = observations.get(id);
        if (!observation?.page.isCurrent()) throw stale();
        const page = await getPage(id);
        if (
          !alive() ||
          page?.id !== id ||
          !page.isCurrent() ||
          !observation.page.isCurrent()
        )
          throw stale();
        const command =
          func === pageGuidance
            ? { subaction: "guide", guidance: args[0] }
            : { ...args[0], validateOnly: args[2] === true };
        const reply = await control(page, {
          documentId: observation.documentId,
          command,
        });
        if (!alive() || !page.isCurrent() || !observation.page.isCurrent())
          throw stale();
        if (surfaceId(reply.documentId ?? "") !== surfaceId(observation.documentId)) throw stale();
        return [{ documentId: surfaceId(reply.documentId), result: reply.result }];
      },
    },
  };
  const authority = createTaskBindings({
    bindings,
    read: async (key) => records.get(key),
    write: async (key, value) => {
      records.set(key, structuredClone(value));
    },
    clearGuidance: async (id) => {
      observations.delete(id);
      await guidance.clearTab(id, { confirmHidden: true });
    },
    getUrl: async (id) => {
      const page = await getPage(id);
      if (page?.id !== id) throw stale();
      return page.url;
    },
    validTabId: validPageId,
  });
  const guidance = createTaskGuidance(api, authority.scope, {
    validTabId: validPageId,
    pageId: (id) => id,
  });
  const requireCurrent = (current) => {
    if (!current()) throw stale();
  };
  const run = async (message, signal) => {
    const current = () => alive() && !signal?.aborted;
    requireCurrent(current);
    if (
      !message ||
      typeof message !== "object" ||
      typeof message.id !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(message.id)
    )
      throw failure(
        "INVALID_REQUEST",
        "A unique command identity is required.",
      );
    if (message.type === "current-page") {
      if (Object.keys(message).some((key) => !["type", "id"].includes(key)))
        throw failure("INVALID_REQUEST", "Invalid current-page request.");
      const page = await getPage();
      requireCurrent(current);
      if (!page) return null;
      if (!validPageId(page.id) || !page.isCurrent()) throw stale();
      const url = parseUrl(page.url);
      if (!url || url.protocol !== "https:" || url.username || url.password)
        return null;
      return { tabId: surfaceId(page.id), origin: url.origin, title: page.title ?? "" };
    }
    if (message.type === "task-guide") {
      if (
        message.guidance?.answers !== undefined ||
        message.guidance?.tone === "offer"
      )
        throw failure("UNSUPPORTED", "Answers belong in the trusted host.");
      return guidance.handle(message, current);
    }
    const checking = message.type === "validate-target";
    if (
      (message.type !== "command" && !checking) ||
      Object.keys(message).some(
        (key) => !["type", "id", "command"].includes(key),
      )
    )
      throw failure("INVALID_REQUEST", "Invalid surface command.");
    const command = message.command;
    if (
      !command ||
      !validPageId(command.id) ||
      !command.taskContext ||
      !["snapshot", "click", "fill", "select", "scroll", "follow"].includes(
        command.subaction,
      ) ||
      (checking &&
        (command.subaction === "snapshot" ||
          typeof command.selector !== "string" ||
          typeof command.expectedSelector !== "string" ||
          !command.expectedSelector ||
          Object.hasOwn(command, "commitGrant"))) ||
      Object.keys(command).some(
        (key) =>
          ![
            "subaction",
            "id",
            "taskContext",
            "taskExpiresAt",
            "selector",
            "text",
            "direction",
            "expectedSelector",
            "actionText",
            "commitGrant",
            "structuredRegions",
          ].includes(key),
      ) ||
      (command.structuredRegions !== undefined &&
        (command.subaction !== "snapshot" ||
          typeof command.structuredRegions !== "boolean"))
    )
      throw failure(
        "POLICY_BLOCKED",
        "A fixed command with a bound task is required.",
      );
    const key = checking ? undefined : `request:${message.id}`;
    if (key !== undefined && records.has(key))
      throw failure(
        "UNCERTAIN_OUTCOME",
        "This request was already admitted; observe without replaying it.",
      );
    const scoped = await authority.scope(command);
    const page = await getPage(command.id);
    const valid = () =>
      current() &&
      scoped.current() &&
      page !== undefined && page !== null && surfaceId(page.id) === command.id &&
      page.isCurrent();
    requireCurrent(valid);
    if (key !== undefined) records.set(key, "admitted");
    if (command.subaction === "snapshot") {
      observations.delete(surfaceId(page.id));
      const reply = await control(
        page,
        {
          command: {
            subaction: "snapshot",
            ...(command.structuredRegions === true
              ? { structuredRegions: true }
              : {}),
            taskPolicy: scoped.command.taskPolicy,
          },
        },
        signal,
      );
      requireCurrent(valid);
      const result = reply?.result;
      const resultUrl = parseUrl(result?.url);
      if (
        surfaceType(reply?.frameScope ?? "") !== "main" ||
        typeof reply.documentId !== "string" ||
        !result?.complete ||
        typeof result.snapshotId !== "string" ||
        !Array.isArray(result.elements) ||
        !resultUrl ||
        resultUrl.origin !== originText(scoped.command.taskPolicy.origin)
      )
        throw failure(
          "INCOMPLETE_SNAPSHOT",
          "The native page observation is incomplete or changed origin.",
        );
      observations.set(surfaceId(page.id), {
        page,
        documentId: surfaceId(reply.documentId),
        snapshotId: surfaceId(result.snapshotId),
      });
      return {
        id: surfaceId(page.id),
        snapshotId: surfaceId(result.snapshotId),
        frames: [
          {
            ...result,
            frameId: 0,
            documentId: reply.documentId,
            elements: result.elements.map(({ id, ...element }) => ({
              ...element,
              selector: `${result.snapshotId}:0:${id}`,
            })),
            blockers: blockerSelectors(
              result.blockers,
              `${result.snapshotId}:0`,
            ),
          },
        ],
      };
    }
    const observation = observations.get(surfaceId(page.id));
    const match = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}):0:(\d+)$/.exec(command.selector ?? "");
    if (
      !observation?.page.isCurrent() ||
      !match ||
      surfaceId(match[1]) !== surfaceId(observation.snapshotId)
    )
      throw stale();
    if (checking) {
      const reply = await control(
        page,
        {
          documentId: observation.documentId,
          command: {
            ...scoped.command,
            snapshotId: match[1],
            nodeId: match[2],
            validateOnly: true,
          },
        },
        signal,
      );
      if (
        !valid() ||
        observations.get(surfaceId(page.id)) !== observation ||
        !observation.page.isCurrent() ||
        surfaceType(reply.frameScope ?? "") !== "main" ||
        surfaceId(reply.documentId ?? "") !== surfaceId(observation.documentId) ||
        reply.result?.validated !== true
      )
        throw stale();
      return { validated: true };
    }
    let feedback,
      outcome,
      fault,
      inputDispatched = false;
    try {
      feedback = await guidance.prepareAction(
        scoped.command,
        message.id,
        valid,
      );
      requireCurrent(() => valid() && feedback.current());
      observations.delete(surfaceId(page.id));
      inputDispatched = true;
      const reply = await control(
        page,
        {
          documentId: observation.documentId,
          command: {
            ...scoped.command,
            snapshotId: match[1],
            nodeId: match[2],
            taskPolicy: {
              ...scoped.command.taskPolicy,
              actionId: feedback.actionId,
            },
          },
        },
        signal,
      );
      if (
        !valid() ||
        !feedback.current() ||
        surfaceId(reply.documentId ?? "") !== surfaceId(observation.documentId) ||
        reply.result?.dispatched !== true
      )
        throw failure(
          "UNCERTAIN_OUTCOME",
          "The page effect needs fresh readback; do not replay it.",
        );
      outcome = reply.result;
    } catch (error) {
      fault = {
        error:
          inputDispatched && error?.code !== "UNCERTAIN_OUTCOME"
            ? failure(
                "UNCERTAIN_OUTCOME",
                "The page effect needs fresh readback; do not replay it.",
              )
            : error,
      };
    }
    try {
      await guidance.cancel(message.id);
    } catch (error) {
      // Cleanup cannot turn a completed/unknown effect into a pre-effect
      // STALE_REF refusal that the task runtime could retry.
      fault = {
        error: inputDispatched
          ? failure(
              "UNCERTAIN_OUTCOME",
              "The input may have run, but guidance cleanup was not confirmed; observe without replaying.",
            )
          : error,
      };
    }
    if (fault) throw fault.error;
    return outcome;
  };
  const handle = (input, { signal } = {}) => {
    // Copy before queueing; a caller cannot change authority during an await.
    const message = plainMessage(structuredClone(input));
    const invoke = async () => {
      try {
        if (message?.type === "task-bind") {
          return await authority.bind(message, () => alive() && !signal?.aborted);
        }
        return await run(message, signal);
      } catch (error) {
        const code = surfaceErrorCode(error);
        if (code) error.code = code;
        throw error;
      }
    };
    if (message?.type === "task-bind") return invoke();
    const next = processing.then(invoke);
    processing = next.catch(() => {});
    return next;
  };
  handle.close = async () => {
    retired = true;
    observations.clear();
    for (const [id, binding] of bindings)
      bindings.set(id, { ...binding, revoked: true });
    // Cleanup uses the host's separate owner-fenced port after task retirement.
    await Promise.all(
      (await listPages()).map((page) => cleanup(page.id, "hide")),
    );
  };
  return handle;
}
