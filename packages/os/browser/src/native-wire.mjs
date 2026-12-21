/** Validates native commands and admits complete messages within Chromium's native-message limit. */
export const MAX_NATIVE_BYTES = 48 * 1024;
export const MAX_ASSEMBLED_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;
const MAX_PENDING_TRANSFERS = 16;
export class BridgeError extends Error {
  kind;
  /** Stable machine-readable cause, sent beside `kind` so callers never match `message`. */
  reason;
  constructor(kind, message, reason) {
    super(message);
    this.kind = kind;
    this.reason = reason;
  }
}
function stringifyNativeMessage(value) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new BridgeError(
      "INVALID_REQUEST",
      "Native message must be JSON-serializable.",
    );
  }
  if (typeof json !== "string")
    throw new BridgeError(
      "INVALID_REQUEST",
      "Native message must be JSON-serializable.",
    );
  return json;
}
export function serializeCompleteMessage(value) {
  const json = stringifyNativeMessage(value);
  if (new TextEncoder().encode(json).byteLength > MAX_NATIVE_BYTES)
    throw new BridgeError(
      "PAYLOAD_TOO_LARGE",
      "Complete browser result exceeds the native transport limit; request an explicit element selector or narrower operation.",
    );
  return value;
}
const actions = new Set([
  "list",
  "open",
  "navigate",
  "snapshot",
  "click",
  "fill",
  "select",
  "scroll",
  "follow",
  "back",
  "forward",
  "reload",
  "close",
]);
export function parseCommand(value) {
  if (
    !value ||
    typeof value !== "object" ||
    value.type !== "command" ||
    typeof value.id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(value.id)
  )
    throw new BridgeError(
      "INVALID_REQUEST",
      "Native request identity is invalid.",
    );
  const command = value.command;
  if (
    !command ||
    typeof command !== "object" ||
    !actions.has(String(command.subaction))
  )
    throw new BridgeError("UNSUPPORTED", "Unsupported typed browser command.");
  if (Object.hasOwn(command, "statementRegions"))
    throw new BridgeError(
      "POLICY_BLOCKED",
      "Statement regions are read only by a local native surface.",
    );
  if (
    !["list", "open"].includes(String(command.subaction)) &&
    (typeof command.id !== "string" ||
      !/^\d+$/.test(command.id) ||
      !Number.isSafeInteger(Number(command.id)))
  )
    throw new BridgeError(
      "INVALID_REQUEST",
      "An explicit Chromium tab ID is required.",
    );
  if (["open", "navigate"].includes(String(command.subaction))) {
    let url;
    try {
      url = new URL(String(command.url));
    } catch {
      throw new BridgeError(
        "INVALID_REQUEST",
        "Navigation requires a valid HTTP(S) URL.",
      );
    }
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new BridgeError(
        "POLICY_BLOCKED",
        "Navigation requires HTTP(S) without embedded credentials.",
      );
  }
  if (
    ["click", "fill", "select", "scroll", "follow"].includes(
      String(command.subaction),
    ) &&
    typeof command.selector !== "string"
  )
    throw new BridgeError(
      "INVALID_REQUEST",
      "Use an element selector from the latest snapshot.",
    );
  if (
    ["fill", "select"].includes(String(command.subaction)) &&
    typeof command.text !== "string"
  )
    throw new BridgeError(
      "INVALID_REQUEST",
      "Fill or select requires a text string.",
    );
  return { id: value.id, command };
}

export function encodeNativeMessage(message) {
  const json = stringifyNativeMessage(message);
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength <= MAX_NATIVE_BYTES) return [message];
  const id = crypto.randomUUID();
  const count = Math.ceil(bytes.byteLength / CHUNK_BYTES);
  const frames = [];
  for (let index = 0; index < count; index++) {
    const part = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    let binary = "";
    for (const byte of part) binary += String.fromCharCode(byte);
    frames.push({ type: "chunk", id, index, count, data: btoa(binary) });
  }
  return frames;
}

export class NativeMessageAssembler {
  pending = new Map();
  accept(frame) {
    serializeCompleteMessage(frame);
    if (frame?.type !== "chunk") return frame;
    if (
      typeof frame.id !== "string" ||
      !Number.isSafeInteger(frame.index) ||
      !Number.isSafeInteger(frame.count) ||
      frame.count < 1 ||
      frame.index < 0 ||
      frame.index >= frame.count ||
      typeof frame.data !== "string"
    )
      throw new BridgeError("INVALID_REQUEST", "Invalid native chunk framing.");
    if (frame.count > Math.ceil(MAX_ASSEMBLED_BYTES / CHUNK_BYTES))
      throw new BridgeError(
        "PAYLOAD_TOO_LARGE",
        "Native chunk count exceeds the assembled message limit.",
      );
    let transfer = this.pending.get(frame.id);
    if (!transfer) {
      if (frame.index !== 0)
        throw new BridgeError(
          "INVALID_REQUEST",
          "Native chunks must start at zero.",
        );
      if (this.pending.size >= MAX_PENDING_TRANSFERS)
        throw new BridgeError(
          "PAYLOAD_TOO_LARGE",
          "Too many incomplete native transfers are pending.",
        );
      transfer = { count: frame.count, parts: [], length: 0 };
      this.pending.set(frame.id, transfer);
    }
    if (
      transfer.count !== frame.count ||
      transfer.parts.length !== frame.index
    ) {
      this.pending.delete(frame.id);
      throw new BridgeError(
        "INVALID_REQUEST",
        "Native chunks arrived out of order.",
      );
    }
    let part;
    try {
      part = Uint8Array.from(atob(frame.data), (value) =>
        value.charCodeAt(0),
      );
    } catch {
      this.pending.delete(frame.id);
      throw new BridgeError("INVALID_REQUEST", "Invalid native chunk payload.");
    }
    if (
      part.length > CHUNK_BYTES ||
      (frame.index < frame.count - 1 && part.length !== CHUNK_BYTES)
    ) {
      this.pending.delete(frame.id);
      throw new BridgeError("INVALID_REQUEST", "Invalid native chunk size.");
    }
    transfer.parts.push(part);
    transfer.length += part.length;
    if (transfer.length > MAX_ASSEMBLED_BYTES) {
      this.pending.delete(frame.id);
      throw new BridgeError(
        "PAYLOAD_TOO_LARGE",
        "Assembled native message exceeds the transport limit.",
      );
    }
    if (transfer.parts.length !== transfer.count) return null;
    this.pending.delete(frame.id);
    const bytes = new Uint8Array(transfer.length);
    let offset = 0;
    for (const part of transfer.parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new BridgeError(
        "INVALID_REQUEST",
        "Invalid reassembled native message.",
      );
    }
  }
}

/** Stops one-way Binder queues from exhausting their shared buffer. Acknowledgements
 * confirm receipt of a chunk only; they never acknowledge the browser effect. */
export class NativeMessageSender {
  waiting = new Map();
  ended = null;
  post;
  constructor(post) {
    this.post = post;
  }

  acceptAcknowledgement(frame) {
    if (!frame || typeof frame !== "object" || frame.type !== "chunk-ack")
      return false;
    if (typeof frame.id !== "string" || !Number.isSafeInteger(frame.index))
      throw new BridgeError(
        "INVALID_REQUEST",
        "Invalid native chunk acknowledgement.",
      );
    const key = `${frame.id}:${frame.index}`;
    const pending = this.waiting.get(key);
    if (!pending)
      throw new BridgeError(
        "INVALID_REQUEST",
        "Unexpected native chunk acknowledgement.",
      );
    this.waiting.delete(key);
    clearTimeout(pending.timer);
    pending.resolve();
    return true;
  }

  async send(message) {
    for (const frame of encodeNativeMessage(message)) {
      if (this.ended) throw this.ended;
      if (frame.type !== "chunk") {
        this.post(frame);
        continue;
      }
      await new Promise((resolve, reject) => {
        const key = `${frame.id}:${frame.index}`;
        const timer = setTimeout(() => {
          this.waiting.delete(key);
          reject(
            new BridgeError(
              "UNCERTAIN_OUTCOME",
              "Native chunk receipt timed out; no message is replayed.",
            ),
          );
        }, 10000);
        this.waiting.set(key, { resolve, reject, timer });
        try {
          this.post(frame);
        } catch (error) {
          this.waiting.delete(key);
          clearTimeout(timer);
          reject(error);
        }
      });
    }
  }

  close(error) {
    this.ended = error;
    for (const pending of this.waiting.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.waiting.clear();
  }
}

/** Call only after the assembler has validated and retained the complete chunk. */
export function acknowledgeNativeChunk(frame, post) {
  if (frame?.type === "chunk")
    post({ type: "chunk-ack", id: frame.id, index: frame.index });
}
