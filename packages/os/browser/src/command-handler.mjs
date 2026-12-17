/** Consumes native requests once; cancellation bypasses the command queue. */
import {
  answeredInTime,
  executeCommand,
  prepareCommand,
} from "./commands.mjs";
import { applyEffectWatch, WATCHED_EFFECTS } from "./effect-watch.mjs";
import {
  createManualActivity,
  installManualActivity,
} from "./manual-activity.mjs";
import { BridgeError, parseCommand } from "./protocol.mjs";
import { createTaskBindings } from "./task-bindings.mjs";
import { createTaskGuidance } from "./task-guidance.mjs";

export function commandText(value) {
  // eslint-disable-next-line no-control-regex -- the class deliberately strips C0/C1 controls and invisible format characters
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

export function commandType(value) {
  return commandText(value).toLowerCase().replace(/[\s_]+/g, "-");
}

function plainTabId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === "string" ? commandText(value) : value;
}

export function plainMessage(message) {
  if (!message || typeof message !== "object") return message;
  const plain = {};
  for (const [key, value] of Object.entries(message)) {
    const name = commandText(key).toLowerCase();
    if ((name === "command" || name === "binding") && value && typeof value === "object" && !Array.isArray(value)) {
      const nested = {};
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        const nestedName = commandText(nestedKey);
        nested[nestedName] = nestedName === "subaction" && typeof nestedValue === "string" ? commandType(nestedValue).replace(/-/g, "") : (name === "command" && nestedName === "id") || (name === "binding" && nestedName === "tabId") ? plainTabId(nestedValue) : nestedValue;
      }
      plain[name] = nested;
    } else {
      plain[name] = (name === "id" || name === "owner") && typeof value === "string" ? commandText(value) : name === "type" && typeof value === "string" ? commandType(value) : value;
    }
  }
  return plain;
}

/**
 * `effects` is the network watch (createEffectWatch). Without one, task
 * snapshots report only what the page itself saw.
 */
export function createCommandHandler(browser, { effects } = {}) {
  const api = answeredInTime(browser);
  let protectionAdvisory = null;
  let protectionRevision = 0;
  const cancelled = new Set();
  const bindings = new Map();
  const activity = createManualActivity(
    api,
    (tabId) => liveBinding(tabId),
    (tabId) => settled(tabId),
  );
  let bindingQueue = Promise.resolve();
  const guidance = createTaskGuidance(api, (...args) => scope(...args));
  const { bind, scope, blocked, validId, liveBinding, settled } =
    createTaskBindings({
      bindings,
      read: async (key) => (await api.storage.local.get(key))[key],
      write: (key, value) => api.storage.local.set({ [key]: value }),
      clearGuidance: (tabId) => guidance.clearTab(tabId),
      getUrl: async (tabId) => (await api.tabs.get(Number(tabId))).url,
      validTabId: (value) =>
        (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
        (typeof value === "string" &&
          /^\d+$/.test(commandText(value)) &&
          Number.isSafeInteger(Number(commandText(value)))),
    });
  let processing = Promise.resolve();
  // Requests still waiting for their turn in the queue, by ID, and the
  // cancelled ones among them that were already answered.
  const queued = new Map();
  const answered = new Set();
  const cancelledReply = (id) => ({
    type: "result",
    id,
    ok: false,
    error: {
      kind: "STALE_REF",
      message: "The request was cancelled before it took effect.",
      reason: "request-cancelled",
    },
  });

  async function handle(message, sender, connectionCurrent) {
    let isCurrent = connectionCurrent;
    let request;
    // A cancelled request is answered once it has stopped, so the host knows
    // that nothing of it is still on its way to the page ("cancel-reply").
    const stopped = () =>
      request &&
      cancelled.has(request.id) &&
      !answered.has(request.id) &&
      connectionCurrent()
        ? sender.send(cancelledReply(request.id))
        : undefined;
    try {
      if (!isCurrent()) return;
      request = parseCommand(message);
      isCurrent = () => connectionCurrent() && !cancelled.has(request.id);
      if (!isCurrent()) return stopped();
      const key = `request:${request.id}`;
      const previous = (await api.storage.local.get(key))[key];
      if (previous)
        throw new BridgeError(
          "UNCERTAIN_OUTCOME",
          "This request ID was already admitted; inspect the same tab before issuing a new request.",
        );
      const scoped = await scope(request.command);
      const transportCurrent = isCurrent;
      isCurrent = () => transportCurrent() && scoped.current();
      request.command = scoped.command;
      const prepared = await prepareCommand(api, request.command);
      if (!isCurrent()) return stopped();
      await api.storage.local.set({ [key]: "admitted" });
      if (!isCurrent()) return stopped();
      let feedback;
      if (
        request.command.taskPolicy &&
        ["click", "fill", "select", "scroll", "follow"].includes(
          request.command.subaction,
        )
      ) {
        feedback = await guidance.prepareAction(
          request.command,
          request.id,
          isCurrent,
        );
        request.command.taskPolicy.actionId = feedback.actionId;
        const priorCurrent = isCurrent;
        isCurrent = () => priorCurrent() && feedback.current();
      }
      const command = request.command;
      if (typeof command.subaction === "string") command.subaction = commandType(command.subaction).replace(/-/g, "");
      const tabId = Number(commandText(command.id));
      let cancelWatch;
      if (effects && command.taskPolicy) {
        if (WATCHED_EFFECTS.includes(command.subaction))
          cancelWatch = effects.arm(
            tabId,
            command.taskPolicy,
            command.subaction,
          );
        // The host's own navigation is not something the page did.
        else if (command.subaction !== "snapshot")
          cancelWatch = effects.close(tabId, Date.now(), { host: true });
      } else if (
        effects &&
        ["navigate", "back", "forward", "reload", "close"].includes(
          command.subaction,
        )
      )
        cancelWatch = effects.close(tabId, Date.now(), { host: true });
      let result;
      try {
        try {
          result = await executeCommand(
            api,
            request.command,
            prepared,
            isCurrent,
          );
        } catch (error) {
          // Refused before the page acted (a stale ref, or a navigation the
          // policy blocked): the earlier watch still holds.
          if (
            error instanceof BridgeError &&
            error.kind !== "UNCERTAIN_OUTCOME"
          )
            cancelWatch?.();
          throw error;
        }
        if (
          request.command.taskPolicy &&
          request.command.subaction === "snapshot"
        ) {
          const binding = bindings.get(commandText(request.command.id));
          if (!isCurrent()) throw blocked();
          const installed = await api.scripting.executeScript({
            target: { tabId: Number(commandText(request.command.id)), frameIds: [0] },
            world: "ISOLATED",
            func: installManualActivity,
            args: [binding.bindingRevision, binding.expiresAt],
          });
          if (!isCurrent()) throw blocked();
          const manualActivity = await activity.read(binding);
          // A submit whose reply was lost is a gap only when the journal
          // does not hold its event. Each gap names its submit's event ID, so
          // the host tells a new failure from one it already checked.
          const recorded = new Set(
            manualActivity.events.map((event) => event.eventId),
          );
          const gapEvents = new Set();
          const frames = Array.isArray(installed) ? installed : [];
          const listenerInstalled = frames.some(
            (frame) => frame?.result?.installed === true,
          );
          for (const frame of frames) {
            const ids = (list) =>
              (Array.isArray(list) ? list : [])
                .map((id) => typeof id === "string" ? commandText(id).toLowerCase().replace(/^\{|\}$/g, "") : id)
                .filter((id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id));
            for (const id of ids(frame?.result?.refused)) gapEvents.add(id);
            for (const id of ids(frame?.result?.unconfirmed))
              if (!recorded.has(id)) gapEvents.add(id);
          }
          // The newest gaps are kept when a document has more than 256.
          manualActivity.captureGapEvents = [...gapEvents].slice(-256);
          manualActivity.captureGap =
            !listenerInstalled ||
            gapEvents.size > 0 ||
            frames.some((frame) => frame?.result?.captureGap === true);
          if (!isCurrent()) throw blocked();
          for (const frame of result.frames || [])
            if (frame.frameId === 0) frame.manualActivity = manualActivity;
        }
        applyEffectWatch(effects, command, result);
        if (feedback) await new Promise((resolve) => setTimeout(resolve, 150));
      } finally {
        if (feedback) await guidance.cancel(request.id);
      }
      await sender.send({
        type: "result",
        id: request.id,
        ok: true,
        result,
      });
    } catch (error) {
      const reply = {
        type: "result",
        id:
          request?.id ??
          (typeof message?.id === "string" ? message.id : "invalid"),
        ok: false,
        error: {
          kind: error instanceof BridgeError ? error.kind : "UNCERTAIN_OUTCOME",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof BridgeError && error.reason
            ? { reason: error.reason }
            : {}),
        },
      };
      await sender.send(reply);
    }
  }

  const dispatch = (rawMessage, sender, isCurrent) => {
    const message = plainMessage(rawMessage);
    if (message?.type === "protection-owner") {
      if (
        !validId(message.id) ||
        (message.owner !== null && !validId(message.owner)) ||
        Object.keys(message).some(
          (key) => !["type", "id", "owner"].includes(key),
        )
      )
        return Promise.reject(
          new BridgeError(
            "INVALID_REQUEST",
            "Invalid protection account context.",
          ),
        );
      if (!isCurrent()) return Promise.resolve();
      const revision = ++protectionRevision;
      // SetOwner fences the previous account synchronously, before any page update.
      const changed = protectionAdvisory
        ? protectionAdvisory.setOwner(message.owner)
        : Promise.reject(
            new BridgeError("UNSUPPORTED", "Website advice is not enabled."),
          );
      return changed
        .then((result) => {
          if (!isCurrent() || revision !== protectionRevision)
            throw new BridgeError(
              "STALE_REF",
              "Protection account context changed.",
            );
          return sender.send({
            type: "result",
            id: message.id,
            ok: true,
            result,
          });
        })
        .catch((error) =>
          sender.send({
            type: "result",
            id: message.id,
            ok: false,
            error: {
              kind:
                error instanceof BridgeError ? error.kind : "UNCERTAIN_OUTCOME",
              message: "Website advice account context was not confirmed.",
            },
          }),
        );
    }
    if (message?.type === "task-guide") {
      return guidance
        .handle(message, () => isCurrent() && !cancelled.has(message.id))
        .then(
          (result) =>
            sender.send({ type: "result", id: message.id, ok: true, result }),
          (error) =>
            sender.send({
              type: "result",
              id:
                typeof message.id === "string" && message.id
                  ? message.id
                  : "invalid",
              ok: false,
              error: {
                kind:
                  error instanceof BridgeError
                    ? error.kind
                    : "UNCERTAIN_OUTCOME",
                message: "Task guidance was not displayed.",
              },
            }),
        );
    }
    if (message?.type === "task-bind") {
      const bound = bindingQueue.then(async () => {
        const result = await bind(message, isCurrent);
        await sender.send({ type: "result", id: message.id, ok: true, result });
      });
      bindingQueue = bound.catch(() => {});
      return bound.catch((error) =>
        sender.send({
          type: "result",
          id:
            typeof message.id === "string" && message.id
              ? message.id
              : "invalid",
          ok: false,
          error: {
            kind: error instanceof BridgeError ? error.kind : "POLICY_BLOCKED",
            message: "Task binding was not activated.",
          },
        }),
      );
    }
    if (message?.type === "cancel") {
      if (
        typeof message.id !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(message.id) ||
        Object.keys(message).some((key) => !["type", "id"].includes(key))
      ) {
        return Promise.reject(
          new BridgeError("INVALID_REQUEST", "Invalid cancellation identity."),
        );
      }
      if (!isCurrent()) return Promise.resolve();
      // In-memory fencing occurs synchronously, even while persistence is pending.
      cancelled.add(message.id);
      // A request still waiting for its turn has not started, so nothing of
      // it can reach the page: answer now, not after the requests ahead of it.
      const waiting = queued.get(message.id);
      let early;
      if (waiting?.isCurrent() && !answered.has(message.id)) {
        answered.add(message.id);
        early = waiting.sender.send(cancelledReply(message.id));
      }
      return Promise.all([
        early,
        guidance.cancel(message.id),
        api.storage.local.set({ [`request:${message.id}`]: "cancelled" }),
      ]);
    }
    const id = typeof message?.id === "string" ? message.id : null;
    const entry = { sender, isCurrent };
    if (id !== null) queued.set(id, entry);
    processing = processing
      .then(() => {
        if (queued.get(id) === entry) queued.delete(id);
        return handle(message, sender, isCurrent);
      })
      .finally(() => {
        if (!queued.has(id)) answered.delete(id);
      });
    const admitted = processing;
    processing = processing.catch(() => {});
    return admitted;
  };
  // Called only by the generated worker composition, never by a website message.
  dispatch.attachProtectionAdvisory = (advisory) => {
    if (protectionAdvisory) throw Error("Website advice is already attached");
    protectionAdvisory = advisory;
  };
  dispatch.hasProtectionAdvisory = () => protectionAdvisory !== null;
  dispatch.recordManualActivity = (message, sender) =>
    activity.record(message, sender);
  dispatch.answerGuide = (message, sender) => guidance.answer(message, sender);
  dispatch.dismissGuide = (message, sender) =>
    guidance.dismiss(message, sender);
  dispatch.disconnect = () => {
    protectionRevision++;
    const retired = protectionAdvisory?.setOwner(null);
    for (const [tabId, binding] of bindings)
      bindings.set(tabId, { ...binding, revoked: true });
    return Promise.all([retired, guidance.clearAll()]);
  };
  dispatch.recover = async () => {
    await dispatch.disconnect();
    await guidance.recover();
  };
  return dispatch;
}
