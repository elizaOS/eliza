// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/account.md, "Only an authenticated Primary device can link or unlink companion devices, always behind Owner review, and device 1 can never be unlinked"
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"

export class SignalWireError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "SignalWireError"
    this.status = status
    this.code = code
  }
}

export interface DecodedProvisionEnvelope {
  readonly publicKey: Uint8Array
  readonly body: Uint8Array
}

export interface DecodedProvisionMessage {
  readonly aciIdentityKeyPublic: Uint8Array
  readonly aciIdentityKeyPrivate: Uint8Array
  readonly pniIdentityKeyPublic?: Uint8Array
  readonly pniIdentityKeyPrivate?: Uint8Array
  readonly number?: string
  readonly aci: string
  readonly pni?: string
  readonly provisioningCode: string
  readonly userAgent?: string
  readonly profileKey?: Uint8Array
}

export interface DecodedSignalEnvelope {
  readonly type: number
  readonly sourceServiceId?: string
  readonly sourceDevice: number
  readonly timestamp: number
  readonly content?: Uint8Array
  readonly serverGuid?: string
}

export interface DecodedSignalQuote {
  readonly id: number
  readonly author?: string
  readonly text?: string
}

export interface DecodedSignalReaction {
  readonly emoji: string
  readonly remove: boolean
  readonly targetAuthorAci?: string
  readonly targetSentTimestamp: number
}

export interface DecodedSignalAttachment {
  readonly id?: string
  readonly contentType?: string
  readonly size?: number
  readonly fileName?: string
  readonly width?: number
  readonly height?: number
  readonly caption?: string
  readonly flags?: number
  readonly voiceNote?: boolean
}

export interface DecodedSignalContent {
  readonly dataMessage?: {
    readonly body: string
    readonly attachments?: readonly DecodedSignalAttachment[]
    readonly timestamp?: number
    readonly expireTimer?: number
    readonly groupId?: string
    readonly quote?: DecodedSignalQuote
    readonly reaction?: DecodedSignalReaction
    readonly deleteTargetTimestamp?: number
  }
  readonly syncSentMessage?: {
    readonly destinationServiceId?: string
    readonly destinationE164?: string
    readonly groupId?: string
    readonly timestamp?: number
    readonly body: string
    readonly attachments?: readonly DecodedSignalAttachment[]
  }
  readonly receiptMessage?: {
    readonly type: number
    readonly timestamps: readonly number[]
  }
  readonly typingMessage?: {
    readonly timestamp: number
    readonly action: number
    readonly groupId?: string
  }
  readonly editMessage?: {
    readonly targetSentTimestamp: number
    readonly body: string
  }
}

export interface ParsedLinkDeviceUri {
  readonly uuid: string
  readonly pubKey: string
}

interface ProtoField {
  readonly fieldNumber: number
  readonly wireType: number
  readonly value: bigint | Uint8Array
}

function readVarint(bytes: Uint8Array, offset: number): { readonly value: bigint; readonly next: number } {
  let result = 0n
  let shift = 0n
  let cursor = offset
  while (cursor < bytes.length) {
    const byte = bytes[cursor] ?? 0
    result |= BigInt(byte & 0x7f) << shift
    cursor += 1
    if ((byte & 0x80) === 0) return { value: result, next: cursor }
    shift += 7n
    if (shift > 63n) throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Protobuf varint overflow.")
  }
  throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Truncated protobuf varint.")
}

function decodeFields(bytes: Uint8Array): readonly ProtoField[] {
  const fields: ProtoField[] = []
  let cursor = 0
  while (cursor < bytes.length) {
    const tag = readVarint(bytes, cursor)
    cursor = tag.next
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 0x7n)
    if (fieldNumber <= 0) throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Invalid protobuf field number.")
    if (wireType === 0) {
      const value = readVarint(bytes, cursor)
      cursor = value.next
      fields.push({ fieldNumber, wireType, value: value.value })
    } else if (wireType === 1) {
      if (cursor + 8 > bytes.length) throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Truncated 64-bit protobuf field.")
      let val = 0n
      for (let i = 0; i < 8; i += 1) val |= BigInt(bytes[cursor + i] ?? 0) << BigInt(i * 8)
      cursor += 8
      fields.push({ fieldNumber, wireType, value: val })
    } else if (wireType === 2) {
      const len = readVarint(bytes, cursor)
      const length = Number(len.value)
      cursor = len.next
      if (!Number.isSafeInteger(length) || length < 0 || cursor + length > bytes.length) {
        throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Truncated length-delimited protobuf field.")
      }
      fields.push({ fieldNumber, wireType, value: bytes.slice(cursor, cursor + length) })
      cursor += length
    } else if (wireType === 5) {
      if (cursor + 4 > bytes.length) throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Truncated 32-bit protobuf field.")
      let val = 0n
      for (let i = 0; i < 4; i += 1) val |= BigInt(bytes[cursor + i] ?? 0) << BigInt(i * 8)
      cursor += 4
      fields.push({ fieldNumber, wireType, value: val })
    } else {
      throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", `Unsupported protobuf wire type ${wireType}.`)
    }
  }
  return fields
}

function encodeVarint(value: bigint): number[] {
  if (value < 0n) throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Negative varint not supported.")
  const out: number[] = []
  let remaining = value
  while (remaining >= 0x80n) {
    out.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

function encodeVarintField(fieldNumber: number, value: number | bigint): number[] {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) {
    throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Protobuf varint value is not a non-negative safe integer.")
  }
  if (typeof value === "bigint" && (value < 0n || value > 0xffffffffffffffffn)) {
    throw new SignalWireError(400, "SIGNAL_MALFORMED_PROTO", "Protobuf varint value is outside the 64-bit range.")
  }
  return [...encodeVarint(BigInt(fieldNumber) << 3n), ...encodeVarint(BigInt(value))]
}

function encodeBytesField(fieldNumber: number, payload: Uint8Array): number[] {
  return [...encodeVarint((BigInt(fieldNumber) << 3n) | 2n), ...encodeVarint(BigInt(payload.length)), ...payload]
}

function encodeStringField(fieldNumber: number, value: string): number[] {
  return encodeBytesField(fieldNumber, new TextEncoder().encode(value))
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false })

function bytesOf(field: ProtoField): Uint8Array | undefined {
  return field.value instanceof Uint8Array ? field.value : undefined
}

function stringOf(field: ProtoField): string | undefined {
  const raw = bytesOf(field)
  return raw === undefined ? undefined : utf8Decoder.decode(raw)
}

function numberOf(field: ProtoField): number | undefined {
  return typeof field.value === "bigint" ? Number(field.value) : undefined
}

export function decodeProvisionEnvelope(bytes: Uint8Array): DecodedProvisionEnvelope {
  let publicKey: Uint8Array | undefined
  let body: Uint8Array | undefined
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) publicKey = bytesOf(field)
    else if (field.fieldNumber === 2) body = bytesOf(field)
  }
  if (publicKey === undefined || publicKey.length === 0 || body === undefined || body.length === 0) {
    throw new SignalWireError(400, "SIGNAL_INVALID_PROVISION_ENVELOPE", "ProvisionEnvelope is missing publicKey or body.")
  }
  return { publicKey, body }
}

export function encodeProvisionEnvelope(input: DecodedProvisionEnvelope): Uint8Array {
  if (input.publicKey.length === 0 || input.body.length === 0) {
    throw new SignalWireError(400, "SIGNAL_INVALID_PROVISION_ENVELOPE", "ProvisionEnvelope is missing publicKey or body.")
  }
  return Uint8Array.from([
    ...encodeBytesField(1, input.publicKey),
    ...encodeBytesField(2, input.body),
  ])
}

export function decodeProvisionMessage(bytes: Uint8Array): DecodedProvisionMessage {
  let aciIdentityKeyPublic: Uint8Array | undefined
  let aciIdentityKeyPrivate: Uint8Array | undefined
  let pniIdentityKeyPublic: Uint8Array | undefined
  let pniIdentityKeyPrivate: Uint8Array | undefined
  let number: string | undefined
  let aci: string | undefined
  let pni: string | undefined
  let provisioningCode: string | undefined
  let userAgent: string | undefined
  let profileKey: Uint8Array | undefined

  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) aciIdentityKeyPublic = bytesOf(field)
    else if (field.fieldNumber === 2) aciIdentityKeyPrivate = bytesOf(field)
    else if (field.fieldNumber === 3) number = stringOf(field)
    else if (field.fieldNumber === 4) provisioningCode = stringOf(field)
    else if (field.fieldNumber === 5) userAgent = stringOf(field)
    else if (field.fieldNumber === 6) profileKey = bytesOf(field)
    else if (field.fieldNumber === 8) aci = stringOf(field)
    else if (field.fieldNumber === 10) pni = stringOf(field)
    else if (field.fieldNumber === 11) pniIdentityKeyPublic = bytesOf(field)
    else if (field.fieldNumber === 12) pniIdentityKeyPrivate = bytesOf(field)
  }
  if (aciIdentityKeyPublic === undefined || aciIdentityKeyPrivate === undefined || aci === undefined || aci.trim() === "" || provisioningCode === undefined || provisioningCode.trim() === "") {
    throw new SignalWireError(400, "SIGNAL_INVALID_PROVISION_MESSAGE", "ProvisionMessage is missing required identity, ACI, or provisioning code.")
  }
  return {
    aciIdentityKeyPublic,
    aciIdentityKeyPrivate,
    ...(pniIdentityKeyPublic === undefined ? {} : { pniIdentityKeyPublic }),
    ...(pniIdentityKeyPrivate === undefined ? {} : { pniIdentityKeyPrivate }),
    ...(number === undefined || number === "" ? {} : { number }),
    aci: aci.trim(),
    ...(pni === undefined || pni === "" ? {} : { pni: pni.trim() }),
    provisioningCode: provisioningCode.trim(),
    ...(userAgent === undefined ? {} : { userAgent }),
    ...(profileKey === undefined ? {} : { profileKey }),
  }
}

export function encodeProvisionMessage(input: DecodedProvisionMessage): Uint8Array {
  if (input.aciIdentityKeyPublic.length === 0 || input.aciIdentityKeyPrivate.length === 0 || input.aci.trim() === "" || input.provisioningCode.trim() === "") {
    throw new SignalWireError(400, "SIGNAL_INVALID_PROVISION_MESSAGE", "ProvisionMessage is missing required identity, ACI, or provisioning code.")
  }
  const out: number[] = [
    ...encodeBytesField(1, input.aciIdentityKeyPublic),
    ...encodeBytesField(2, input.aciIdentityKeyPrivate),
    ...(input.number === undefined ? [] : encodeStringField(3, input.number)),
    ...encodeStringField(4, input.provisioningCode),
    ...(input.userAgent === undefined ? [] : encodeStringField(5, input.userAgent)),
    ...(input.profileKey === undefined ? [] : encodeBytesField(6, input.profileKey)),
    ...encodeStringField(8, input.aci),
    ...(input.pni === undefined ? [] : encodeStringField(10, input.pni)),
    ...(input.pniIdentityKeyPublic === undefined ? [] : encodeBytesField(11, input.pniIdentityKeyPublic)),
    ...(input.pniIdentityKeyPrivate === undefined ? [] : encodeBytesField(12, input.pniIdentityKeyPrivate)),
  ]
  return Uint8Array.from(out)
}

export function decodeSignalEnvelope(bytes: Uint8Array): DecodedSignalEnvelope {
  let type = 0
  let sourceServiceId: string | undefined
  let sourceDevice = 1
  let timestamp = 0
  let content: Uint8Array | undefined
  let serverGuid: string | undefined

  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) type = numberOf(field) ?? 0
    else if (field.fieldNumber === 5) timestamp = numberOf(field) ?? 0
    else if (field.fieldNumber === 7) sourceDevice = numberOf(field) ?? 1
    else if (field.fieldNumber === 8) content = bytesOf(field)
    else if (field.fieldNumber === 9) serverGuid = stringOf(field)
    else if (field.fieldNumber === 11) sourceServiceId = stringOf(field)
  }
  return {
    type,
    ...(sourceServiceId === undefined ? {} : { sourceServiceId }),
    sourceDevice,
    timestamp,
    ...(content === undefined ? {} : { content }),
    ...(serverGuid === undefined ? {} : { serverGuid }),
  }
}

export function encodeSignalEnvelope(input: DecodedSignalEnvelope): Uint8Array {
  const out: number[] = [
    ...encodeVarintField(1, input.type),
    ...encodeVarintField(5, input.timestamp),
    ...encodeVarintField(7, input.sourceDevice),
    ...(input.content === undefined ? [] : encodeBytesField(8, input.content)),
    ...(input.serverGuid === undefined ? [] : encodeStringField(9, input.serverGuid)),
    ...(input.sourceServiceId === undefined ? [] : encodeStringField(11, input.sourceServiceId)),
  ]
  return Uint8Array.from(out)
}

export function padSignalPlaintext(plaintext: Uint8Array): Uint8Array {
  const paddedLength = Math.floor((plaintext.length + 1) / 160 + 1) * 160 - 1
  const padded = new Uint8Array(paddedLength)
  padded.set(plaintext, 0)
  padded[plaintext.length] = 0x80
  return padded
}

export function unpadSignalPlaintext(padded: Uint8Array): Uint8Array {
  for (let i = padded.length - 1; i >= 0; i -= 1) {
    const byte = padded[i]
    if (byte === 0x80) return padded.slice(0, i)
    if (byte !== 0x00) break
  }
  return padded
}

export function encodeSignalTextContent(body: string, timestamp: number, options?: { readonly expireTimer?: number; readonly quote?: DecodedSignalQuote }): Uint8Array {
  const quoteBytes = options?.quote === undefined ? [] : encodeBytesField(8, Uint8Array.from([
    ...encodeVarintField(1, options.quote.id),
    ...(options.quote.author === undefined ? [] : encodeStringField(2, options.quote.author)),
    ...(options.quote.text === undefined ? [] : encodeStringField(3, options.quote.text)),
  ]))
  const dataMessage = Uint8Array.from([
    ...encodeStringField(1, body),
    ...(options?.expireTimer === undefined || options.expireTimer <= 0 ? [] : encodeVarintField(5, options.expireTimer)),
    ...encodeVarintField(7, timestamp),
    ...quoteBytes,
  ])
  const content = Uint8Array.from(encodeBytesField(1, dataMessage))
  return padSignalPlaintext(content)
}

function decodeAttachmentPointer(bytes: Uint8Array): DecodedSignalAttachment | undefined {
  let id: string | undefined
  let contentType: string | undefined
  let size: number | undefined
  let fileName: string | undefined
  let flags: number | undefined
  let width: number | undefined
  let height: number | undefined
  let caption: string | undefined
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) {
      const num = numberOf(field)
      if (num !== undefined && id === undefined) id = String(num)
    } else if (field.fieldNumber === 2) contentType = stringOf(field)
    else if (field.fieldNumber === 4) size = numberOf(field)
    else if (field.fieldNumber === 7) fileName = stringOf(field)
    else if (field.fieldNumber === 8) flags = numberOf(field)
    else if (field.fieldNumber === 9) width = numberOf(field)
    else if (field.fieldNumber === 10) height = numberOf(field)
    else if (field.fieldNumber === 11) caption = stringOf(field)
    else if (field.fieldNumber === 15) {
      const cdnKey = stringOf(field)
      if (cdnKey !== undefined && cdnKey !== "") id = cdnKey
    }
  }
  if (id === undefined && contentType === undefined && fileName === undefined) return undefined
  const voiceNote = flags !== undefined ? (flags & 1) !== 0 : undefined
  return {
    ...(id === undefined ? {} : { id }),
    ...(contentType === undefined ? {} : { contentType }),
    ...(size === undefined ? {} : { size }),
    ...(fileName === undefined ? {} : { fileName }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(caption === undefined ? {} : { caption }),
    ...(flags === undefined ? {} : { flags }),
    ...(voiceNote === undefined ? {} : { voiceNote }),
  }
}

function decodeDataMessage(bytes: Uint8Array): DecodedSignalContent["dataMessage"] {
  let body = ""
  const attachments: DecodedSignalAttachment[] = []
  let timestamp: number | undefined
  let expireTimer: number | undefined
  let groupId: string | undefined
  let quote: DecodedSignalQuote | undefined
  let reaction: DecodedSignalReaction | undefined
  let deleteTargetTimestamp: number | undefined

  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) body = stringOf(field) ?? ""
    else if (field.fieldNumber === 2) {
      const attRaw = bytesOf(field)
      if (attRaw !== undefined) {
        const parsed = decodeAttachmentPointer(attRaw)
        if (parsed !== undefined) attachments.push(parsed)
      }
    } else if (field.fieldNumber === 5) expireTimer = numberOf(field)
    else if (field.fieldNumber === 7) timestamp = numberOf(field)
    else if (field.fieldNumber === 8) {
      const qRaw = bytesOf(field)
      if (qRaw !== undefined) {
        let id = 0
        let author: string | undefined
        let text: string | undefined
        for (const qf of decodeFields(qRaw)) {
          if (qf.fieldNumber === 1) id = numberOf(qf) ?? 0
          else if (qf.fieldNumber === 2) author = stringOf(qf)
          else if (qf.fieldNumber === 3) text = stringOf(qf)
        }
        if (id > 0) quote = { id, ...(author === undefined ? {} : { author }), ...(text === undefined ? {} : { text }) }
      }
    } else if (field.fieldNumber === 15) {
      const groupBytes = bytesOf(field)
      if (groupBytes !== undefined) {
        for (const inner of decodeFields(groupBytes)) {
          if (inner.fieldNumber === 1) {
            const masterKey = bytesOf(inner)
            if (masterKey !== undefined) groupId = `group:${Buffer.from(masterKey).toString("base64url")}`
          }
        }
      }
    } else if (field.fieldNumber === 16) {
      const rRaw = bytesOf(field)
      if (rRaw !== undefined) {
        let emoji = ""
        let remove = false
        let targetAuthorAci: string | undefined
        let targetSentTimestamp = 0
        for (const rf of decodeFields(rRaw)) {
          if (rf.fieldNumber === 1) emoji = stringOf(rf) ?? ""
          else if (rf.fieldNumber === 2) remove = (numberOf(rf) ?? 0) !== 0
          else if (rf.fieldNumber === 3) targetAuthorAci = stringOf(rf)
          else if (rf.fieldNumber === 4) targetSentTimestamp = numberOf(rf) ?? 0
        }
        if (targetSentTimestamp > 0) reaction = { emoji, remove, ...(targetAuthorAci === undefined ? {} : { targetAuthorAci }), targetSentTimestamp }
      }
    } else if (field.fieldNumber === 18) {
      const dRaw = bytesOf(field)
      if (dRaw !== undefined) {
        for (const df of decodeFields(dRaw)) {
          if (df.fieldNumber === 1) deleteTargetTimestamp = numberOf(df)
        }
      }
    }
  }
  if (body === "" && attachments.length === 0 && reaction === undefined && deleteTargetTimestamp === undefined) return undefined
  return {
    body,
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(expireTimer === undefined ? {} : { expireTimer }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(quote === undefined ? {} : { quote }),
    ...(reaction === undefined ? {} : { reaction }),
    ...(deleteTargetTimestamp === undefined ? {} : { deleteTargetTimestamp }),
  }
}

function decodeSyncSent(bytes: Uint8Array): DecodedSignalContent["syncSentMessage"] {
  let destinationE164: string | undefined
  let destinationServiceId: string | undefined
  let groupId: string | undefined
  let timestamp: number | undefined
  let body = ""
  let attachments: readonly DecodedSignalAttachment[] | undefined
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) destinationE164 = stringOf(field)
    else if (field.fieldNumber === 2) timestamp = numberOf(field)
    else if (field.fieldNumber === 3) {
      const messageBytes = bytesOf(field)
      if (messageBytes !== undefined) {
        const parsed = decodeDataMessage(messageBytes)
        if (parsed !== undefined) {
          body = parsed.body
          groupId = parsed.groupId
          attachments = parsed.attachments
        }
      }
    } else if (field.fieldNumber === 7) destinationServiceId = stringOf(field)
  }
  if (body === "" && (attachments === undefined || attachments.length === 0)) return undefined
  return {
    ...(destinationServiceId === undefined ? {} : { destinationServiceId }),
    ...(destinationE164 === undefined ? {} : { destinationE164 }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(timestamp === undefined ? {} : { timestamp }),
    body,
    ...(attachments === undefined ? {} : { attachments }),
  }
}

export function decodeSignalContent(paddedBytes: Uint8Array): DecodedSignalContent {
  const bytes = unpadSignalPlaintext(paddedBytes)
  let dataMessage: DecodedSignalContent["dataMessage"]
  let syncSentMessage: DecodedSignalContent["syncSentMessage"]
  let receiptMessage: DecodedSignalContent["receiptMessage"]
  let typingMessage: DecodedSignalContent["typingMessage"]
  let editMessage: DecodedSignalContent["editMessage"]

  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) {
      const raw = bytesOf(field)
      if (raw !== undefined) dataMessage = decodeDataMessage(raw)
    } else if (field.fieldNumber === 2) {
      const raw = bytesOf(field)
      if (raw !== undefined) {
        for (const syncField of decodeFields(raw)) {
          if (syncField.fieldNumber === 1) {
            const sentRaw = bytesOf(syncField)
            if (sentRaw !== undefined) syncSentMessage = decodeSyncSent(sentRaw)
          }
        }
      }
    } else if (field.fieldNumber === 5) {
      const raw = bytesOf(field)
      if (raw !== undefined) {
        let type = 0
        const timestamps: number[] = []
        for (const rf of decodeFields(raw)) {
          if (rf.fieldNumber === 1) type = numberOf(rf) ?? 0
          else if (rf.fieldNumber === 2) {
            const ts = numberOf(rf)
            if (ts !== undefined) timestamps.push(ts)
          }
        }
        receiptMessage = { type, timestamps }
      }
    } else if (field.fieldNumber === 6) {
      const raw = bytesOf(field)
      if (raw !== undefined) {
        let timestamp = 0
        let action = 0
        let groupId: string | undefined
        for (const tf of decodeFields(raw)) {
          if (tf.fieldNumber === 1) timestamp = numberOf(tf) ?? 0
          else if (tf.fieldNumber === 2) action = numberOf(tf) ?? 0
          else if (tf.fieldNumber === 3) {
            const g = bytesOf(tf)
            if (g !== undefined) groupId = `group:${Buffer.from(g).toString("base64url")}`
          }
        }
        typingMessage = { timestamp, action, ...(groupId === undefined ? {} : { groupId }) }
      }
    } else if (field.fieldNumber === 11) {
      const raw = bytesOf(field)
      if (raw !== undefined) {
        let targetSentTimestamp = 0
        let body = ""
        for (const ef of decodeFields(raw)) {
          if (ef.fieldNumber === 1) targetSentTimestamp = numberOf(ef) ?? 0
          else if (ef.fieldNumber === 2) {
            const inner = bytesOf(ef)
            if (inner !== undefined) body = decodeDataMessage(inner)?.body ?? ""
          }
        }
        if (targetSentTimestamp > 0 && body !== "") editMessage = { targetSentTimestamp, body }
      }
    }
  }
  return {
    ...(dataMessage === undefined ? {} : { dataMessage }),
    ...(syncSentMessage === undefined ? {} : { syncSentMessage }),
    ...(receiptMessage === undefined ? {} : { receiptMessage }),
    ...(typingMessage === undefined ? {} : { typingMessage }),
    ...(editMessage === undefined ? {} : { editMessage }),
  }
}

export function parseSignalLinkUri(raw: string): ParsedLinkDeviceUri | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("sgnl://linkdevice?")) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "sgnl:" || parsed.hostname !== "linkdevice") return undefined
  const uuid = parsed.searchParams.get("uuid")?.trim() ?? ""
  const pubKey = parsed.searchParams.get("pub_key")?.trim() ?? ""
  if (uuid === "" || pubKey === "" || uuid.length > 128 || pubKey.length > 256) return undefined
  return { uuid, pubKey }
}

export function normalizeE164Phone(raw: string): string | undefined {
  const digits = raw.trim().replace(/[^0-9+]/g, "")
  if (!/^\+[1-9][0-9]{6,14}$/.test(digits)) return undefined
  return digits
}

function fingerprintHalf(identityKey: string, stableId: string): Buffer {
  const version = Buffer.from([0x00, 0x02])
  const keyBytes = Buffer.from(identityKey, "utf8")
  const idBytes = Buffer.from(stableId, "utf8")
  let digest = createHash("sha512").update(version).update(keyBytes).update(idBytes).digest()
  for (let i = 1; i < 5200; i += 1) {
    digest = createHash("sha512").update(digest).update(keyBytes).digest()
  }
  return digest
}

function encodeFingerprintDigits(digest: Buffer): string[] {
  const chunks: string[] = []
  for (let i = 0; i < 6; i += 1) {
    const offset = i * 5
    const val = (
      BigInt(digest[offset] ?? 0) * 0x100000000n
      + BigInt(digest[offset + 1] ?? 0) * 0x1000000n
      + BigInt(digest[offset + 2] ?? 0) * 0x10000n
      + BigInt(digest[offset + 3] ?? 0) * 0x100n
      + BigInt(digest[offset + 4] ?? 0)
    ) % 100000n
    chunks.push(String(val).padStart(5, "0"))
  }
  return chunks
}

export function computeSafetyNumber60(
  localIdentityKey: string,
  remoteIdentityKey: string,
  localId = "",
  remoteId = "",
): { readonly digits60: string; readonly fingerprint: string } {
  const localHalf = fingerprintHalf(localIdentityKey, localId)
  const remoteHalf = fingerprintHalf(remoteIdentityKey, remoteId)
  const halves = [
    encodeFingerprintDigits(localHalf).join(" "),
    encodeFingerprintDigits(remoteHalf).join(" "),
  ].sort()
  const digits60 = `${halves[0]} ${halves[1]}`
  const fingerprint = createHash("sha256").update(digits60, "utf8").digest("hex").slice(0, 32)
  return { digits60, fingerprint }
}

export function decodeValidatedBase64(raw: string, maxBytes: number): Buffer {
  const normalized = raw.replace(/\s+/g, "")
  if (normalized === "" || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new SignalWireError(400, "INVALID_ATTACHMENT", "Attachment data is not valid base64.")
  }
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0
  const decodedLength = (normalized.length / 4) * 3 - padding
  if (decodedLength <= 0 || decodedLength > maxBytes) {
    throw new SignalWireError(413, "PAYLOAD_TOO_LARGE", `Attachment exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`)
  }
  return Buffer.from(normalized, "base64")
}

export function generateEphemeralX25519(): { readonly publicKeyDerB64: string; readonly privateKeyDerB64: string } {
  const pair = generateKeyPairSync("x25519")
  return {
    publicKeyDerB64: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKeyDerB64: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  }
}

export function sealEncryptedPayload(plaintext: string, keyMaterial: string): string {
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(keyMaterial, "utf8"), Buffer.from("eliza-signal-keystore-v1", "utf8"), Buffer.from("aes-256-gcm", "utf8"), 32))
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ciphertext]).toString("base64")
}

export function openEncryptedPayload(encoded: string, keyMaterial: string): string {
  const raw = Buffer.from(encoded, "base64")
  if (raw.length < 28) throw new SignalWireError(400, "BACKUP_CORRUPT", "Encrypted payload is truncated.")
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(keyMaterial, "utf8"), Buffer.from("eliza-signal-keystore-v1", "utf8"), Buffer.from("aes-256-gcm", "utf8"), 32))
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ciphertext = raw.subarray(28)
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
  } catch {
    throw new SignalWireError(403, "BACKUP_CORRUPT", "Encrypted payload failed authentication.")
  }
}

export function computeBackupMac(payload: string, passphrase: string): string {
  return createHmac("sha256", Buffer.from(passphrase, "utf8")).update(payload, "utf8").digest("hex")
}

export function verifyBearerConstantTime(providedHeader: string | undefined, expectedToken: string): boolean {
  if (providedHeader === undefined || expectedToken === "") return false
  const prefix = "Bearer "
  if (!providedHeader.startsWith(prefix)) return false
  const supplied = Buffer.from(providedHeader.slice(prefix.length).trim(), "utf8")
  const expected = Buffer.from(expectedToken, "utf8")
  if (supplied.length !== expected.length || supplied.length === 0) return false
  return timingSafeEqual(supplied, expected)
}

export function deriveSharedSecretPreview(privateKeyDerB64: string, peerPublicKeyDerB64: string): string {
  const privateKey = createPrivateKey({ key: Buffer.from(privateKeyDerB64, "base64"), format: "der", type: "pkcs8" })
  const publicKey = createPublicKey({ key: Buffer.from(peerPublicKeyDerB64, "base64"), format: "der", type: "spki" })
  const derived = diffieHellman({ privateKey, publicKey })
  return createHash("sha256").update(derived).digest("hex").slice(0, 16)
}
