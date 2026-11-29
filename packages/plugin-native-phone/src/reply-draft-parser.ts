// spec/nativePhone/index.md, "Story: Check calls and use the dialer without mistaking a handoff for a call"
export const REPLY_DRAFT_PATH = "/api/messages/reply-draft"
export const REPLY_DRAFT_MAX = 320

const REQUEST_FIELDS = ["participant", "messages", "truncated"] as const
const MESSAGE_FIELDS = ["direction", "date", "body"] as const
const CONTACT_NAME_MAX = 128
const MESSAGES_READ_MAX = 20
const MESSAGES_READ_BODY_MAX = 1600
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
  ["\u00AB", "\u00BB"],
]

export interface ReplyDraftMessage {
  readonly direction: "in" | "out"
  readonly date: number
  readonly body: string
}

export interface ReplyDraftThread {
  readonly participant: string | null
  readonly messages: ReplyDraftMessage[]
  readonly truncated: boolean
}

function hasUnsafeChars(text: string, allowLineBreakAndTab: boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f) {
      if (!allowLineBreakAndTab || (code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true
    } else if (code >= 0x7f && code <= 0x9f) {
      return true
    } else if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      return true
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.length === expected.length && expected.every((field) => Object.hasOwn(record, field))
}

function validateReplyDraftMessage(raw: unknown, previousDate: number): ReplyDraftMessage {
  if (!isPlainRecord(raw) || !hasExactKeys(raw, MESSAGE_FIELDS)) {
    throw new Error("Invalid read message")
  }
  const { direction, date, body } = raw
  if (
    (direction !== "in" && direction !== "out")
    || typeof date !== "number"
    || !Number.isSafeInteger(date)
    || date < previousDate
    || typeof body !== "string"
    || body.length > MESSAGES_READ_BODY_MAX
    || hasUnsafeChars(body, true)
  ) {
    throw new Error("Invalid read message")
  }
  return { direction, date, body }
}

export function parseReplyDraftRequest(body: unknown): ReplyDraftThread {
  if (!isPlainRecord(body)) {
    throw new Error("Invalid reply draft request")
  }
  if (!hasExactKeys(body, REQUEST_FIELDS)) {
    throw new Error("Unexpected reply draft request fields")
  }
  const { participant, messages, truncated } = body
  if (
    typeof truncated !== "boolean"
    || !Array.isArray(messages)
    || messages.length > MESSAGES_READ_MAX
    || (participant !== null
      && (typeof participant !== "string"
        || participant.length === 0
        || participant.length > CONTACT_NAME_MAX
        || hasUnsafeChars(participant, false)))
  ) {
    throw new Error("Invalid reply draft request")
  }
  let previous = 0
  const parsed: ReplyDraftMessage[] = []
  for (const item of messages) {
    const message = validateReplyDraftMessage(item, previous)
    previous = message.date
    parsed.push(message)
  }
  const last = parsed.at(-1)
  if (last === undefined || last.direction !== "in") {
    throw new Error("Reply draft needs a last message that was received")
  }
  return {
    participant,
    messages: parsed,
    truncated,
  }
}

export function buildReplyDraftPrompt(thread: ReplyDraftThread): string {
  const data = JSON.stringify(
    thread.messages.map((message) => ({
      from: message.direction === "out" ? "owner" : "them",
      text: message.body,
    })),
  )
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
  return [
    thread.truncated
      ? "These are the most recent messages of a longer conversation."
      : "This is the whole conversation.",
    `<thread>\n${data}\n</thread>`,
    "Write the owner's reply to the last message from `them`, following your rules. Output only the reply text, or NONE.",
  ].join("\n\n")
}

function stripQuotes(text: string): string {
  let out = text
  for (;;) {
    const pair = QUOTE_PAIRS.find(
      ([open, close]) => out.length >= 2 && out.startsWith(open) && out.endsWith(close),
    )
    if (pair === undefined) return out
    out = out.slice(1, -1).trim()
  }
}

export function normalizeReplyDraft(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  let text = stripQuotes(raw.replace(/\s+/g, " ").trim())
  if (text.length === 0 || /^none[.!]?$/i.test(text)) return null
  if (text.length > REPLY_DRAFT_MAX) {
    text = text.slice(0, REPLY_DRAFT_MAX)
    const lastCode = text.charCodeAt(text.length - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) text = text.slice(0, -1)
    text = text.trimEnd()
  }
  return text.length > 0 && text.length <= MESSAGES_READ_BODY_MAX && !hasUnsafeChars(text, true) ? text : null
}
