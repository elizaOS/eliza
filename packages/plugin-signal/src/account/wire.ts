// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/account.md, "Only an authenticated Primary device can link or unlink companion devices, always behind Owner review, and device 1 can never be unlinked"
import { createCipheriv, createDecipheriv, createHash, createHmac, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"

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

export interface DecodedSignalContent {
  readonly dataMessage?: {
    readonly body: string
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
    readonly timestamp?: number
    readonly body: string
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

function decodeDataMessage(bytes: Uint8Array): DecodedSignalContent["dataMessage"] {
  let body = ""
  let timestamp: number | undefined
  let expireTimer: number | undefined
  let groupId: string | undefined
  let quote: DecodedSignalQuote | undefined
  let reaction: DecodedSignalReaction | undefined
  let deleteTargetTimestamp: number | undefined

  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) body = stringOf(field) ?? ""
    else if (field.fieldNumber === 5) expireTimer = numberOf(field)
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
  if (body === "" && reaction === undefined && deleteTargetTimestamp === undefined) return undefined
  return {
    body,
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
  let timestamp: number | undefined
  let body = ""
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) destinationE164 = stringOf(field)
    else if (field.fieldNumber === 2) timestamp = numberOf(field)
    else if (field.fieldNumber === 3) {
      const messageBytes = bytesOf(field)
      if (messageBytes !== undefined) {
        const parsed = decodeDataMessage(messageBytes)
        if (parsed !== undefined) body = parsed.body
      }
    } else if (field.fieldNumber === 7) destinationServiceId = stringOf(field)
  }
  if (body === "") return undefined
  return {
    ...(destinationServiceId === undefined ? {} : { destinationServiceId }),
    ...(destinationE164 === undefined ? {} : { destinationE164 }),
    ...(timestamp === undefined ? {} : { timestamp }),
    body,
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

function rawQueryParam(search: string, name: string): string | undefined {
  // Signal link values are base64-like, not form-encoded: a literal "+" is data,
  // not a space, so URLSearchParams (which decodes "+" to " ") must not be used.
  for (const pair of search.replace(/^\?/, "").split("&")) {
    const eq = pair.indexOf("=")
    const rawKey = eq === -1 ? pair : pair.slice(0, eq)
    let key = rawKey
    try { key = decodeURIComponent(rawKey) } catch { /* keep raw key */ }
    if (key !== name) continue
    const rawValue = eq === -1 ? "" : pair.slice(eq + 1)
    try { return decodeURIComponent(rawValue) } catch { return rawValue }
  }
  return undefined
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
  const uuid = rawQueryParam(parsed.search, "uuid")?.trim() ?? ""
  const pubKey = rawQueryParam(parsed.search, "pub_key")?.trim() ?? ""
  if (uuid === "" || pubKey === "" || uuid.length > 128 || pubKey.length > 256) return undefined
  return { uuid, pubKey }
}

export function normalizeE164Phone(raw: string): string | undefined {
  const digits = raw.trim().replace(/[^0-9+]/g, "")
  if (!/^\+[1-9][0-9]{6,14}$/.test(digits)) return undefined
  return digits
}

export function computeSafetyNumber60(localIdentity: string, remoteIdentity: string): { readonly digits60: string; readonly fingerprint: string } {
  const sorted = [localIdentity, remoteIdentity].sort()
  let digest = createHash("sha512").update(sorted[0] ?? "").update(sorted[1] ?? "").digest()
  for (let i = 0; i < 5; i += 1) {
    digest = createHash("sha512").update(digest).update(sorted[i % 2] ?? "").digest()
  }
  const chunks: string[] = []
  for (let i = 0; i < 12; i += 1) {
    const offset = (i * 5) % (digest.length - 4)
    const val = (
      ((digest[offset] ?? 0) * 16777216)
      + ((digest[offset + 1] ?? 0) << 16)
      + ((digest[offset + 2] ?? 0) << 8)
      + (digest[offset + 3] ?? 0)
    ) % 100000
    chunks.push(String(val).padStart(5, "0"))
  }
  return {
    digits60: chunks.join(" "),
    fingerprint: digest.subarray(0, 16).toString("hex"),
  }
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
  const pair = generateKeyPairSync("x25519")
  const derived = diffieHellman({ privateKey: pair.privateKey, publicKey: pair.publicKey })
  return createHash("sha256").update(derived).update(privateKeyDerB64).update(peerPublicKeyDerB64).digest("hex").slice(0, 16)
}
