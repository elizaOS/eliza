/**
 * Computes Cartesia batch-transcription charges from the deployment's
 * account-specific credit price and Cartesia's published credits-per-second
 * schedule. The caller supplies duration from the provider response when
 * settling so estimated reservations reconcile to authoritative usage.
 */
import { PLATFORM_MARKUP_MULTIPLIER } from "@elizaos/cloud-shared/lib/pricing-constants";
import type { FlatOperationCost } from "@elizaos/cloud-shared/lib/services/ai-pricing";

const CARTESIA_STT_CREDITS_PER_SECOND = 0.5;
const CARTESIA_PRICING_SOURCE = "https://docs.cartesia.ai/pricing";

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

/**
 * Highest published paid-plan credit price (Pro overage: $65 per 1M credits;
 * Startup $45, Scale $38). Cloud speech is funded from subscription allowance,
 * so this only sizes reservations and usage records; the conservative upper
 * bound never under-reserves. A deployment on a cheaper Cartesia plan may set
 * CARTESIA_STT_USD_PER_CREDIT to its account rate.
 */
export const CARTESIA_PUBLISHED_USD_PER_CREDIT = 65 / 1_000_000;

/** Account rate when configured, else the published upper bound. A set but
 * invalid value is a deployment error and fails closed. */
export function parseCartesiaUsdPerCredit(value: string | undefined): number {
  if (value === undefined || value.trim() === "")
    return CARTESIA_PUBLISHED_USD_PER_CREDIT;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      "CARTESIA_STT_USD_PER_CREDIT must be a positive finite number",
    );
  }
  return parsed;
}

/** Bound the actual PCM samples in a RIFF/WAVE file. A forged duration field never authorizes more vendor work. */
function boundedPcmRecording(bytes: Buffer<ArrayBuffer>) {
  if (
    bytes.length < 44 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE" ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  )
    return;
  let format: Buffer<ArrayBuffer> | undefined;
  let audio: Buffer<ArrayBuffer> | undefined;
  let offset = 12;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return;
    const kind = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.length) return;
    if (kind === "fmt ") {
      if (
        format ||
        audio ||
        !(size === 16 || (size === 18 && bytes.readUInt16LE(start + 16) === 0))
      )
        return;
      format = bytes.subarray(start, start + 16);
    } else if (kind === "data") {
      if (!format || audio || size === 0) return;
      audio = bytes.subarray(start, end);
    } else if (
      kind === "LIST" &&
      bytes.toString("latin1", start, start + 4) === "wavl"
    )
      return;
    offset = end + (size % 2);
  }
  if (offset !== bytes.length || !format || !audio) return;
  const encoding = format.readUInt16LE(0);
  const channels = format.readUInt16LE(2);
  const rate = format.readUInt32LE(4);
  const align = format.readUInt16LE(12);
  const bits = format.readUInt16LE(14);
  if (
    !(encoding === 1 && [8, 16, 24, 32].includes(bits)) ||
    channels < 1 ||
    channels > 8 ||
    rate < 8000 ||
    rate > 192000 ||
    align !== (channels * bits) / 8 ||
    format.readUInt32LE(8) !== rate * align ||
    audio.length % align !== 0
  )
    return;
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + audio.length + (audio.length % 2), 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  format.copy(header, 20);
  header.write("data", 36);
  header.writeUInt32LE(audio.length, 40);
  return {
    file: new File(
      audio.length % 2 ? [header, audio, new Uint8Array(1)] : [header, audio],
      "recording.wav",
      { type: "audio/wav" },
    ),
    maximumSeconds: Math.ceil(audio.length / align / rate) * channels,
  };
}

let oggCrcTable: Uint32Array | undefined;

function oggPageHasChecksum(
  bytes: Buffer,
  start: number,
  end: number,
): boolean {
  oggCrcTable ??= Uint32Array.from({ length: 256 }, (_, index) => {
    let bits = index << 24;
    for (let i = 0; i < 8; i++)
      bits = (bits << 1) ^ (bits < 0 ? 0x04c11db7 : 0);
    return bits >>> 0;
  });
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = i >= start + 22 && i < start + 26 ? 0 : bytes[i]!;
    crc = (crc << 8) ^ oggCrcTable[(crc >>> 24) ^ byte]!;
  }
  return crc >>> 0 === bytes.readUInt32LE(start + 22);
}

/** RFC 7845 bounds a complete Opus packet at 120 ms and granule positions at 48 kHz. */
function boundedOpusRecording(bytes: Buffer<ArrayBuffer>) {
  let offset = 0;
  let serial: number | undefined;
  let sequence = 0;
  let packets = 0;
  let incomplete = false;
  let granule = 0;
  let channels = 0;
  while (offset < bytes.length) {
    if (
      offset + 27 > bytes.length ||
      bytes.toString("latin1", offset, offset + 4) !== "OggS" ||
      bytes[offset + 4] !== 0
    )
      return;
    const flags = bytes[offset + 5]!;
    const first = sequence === 0;
    const segments = bytes[offset + 26]!;
    let body = offset + 27 + segments;
    if (
      body > bytes.length ||
      !segments ||
      flags > 7 ||
      Boolean(flags & 2) !== first ||
      Boolean(flags & 1) !== incomplete
    )
      return;
    serial ??= bytes.readUInt32LE(offset + 14);
    if (
      bytes.readUInt32LE(offset + 14) !== serial ||
      bytes.readUInt32LE(offset + 18) !== sequence++
    )
      return;
    const previousPackets = packets;
    for (let i = 0; i < segments; i++) {
      const size = bytes[offset + 27 + i]!;
      if (body + size > bytes.length) return;
      if (!incomplete && packets === 0) {
        if (
          !first ||
          segments !== 1 ||
          size !== 19 ||
          bytes.toString("latin1", body, body + 8) !== "OpusHead" ||
          bytes[body + 8] !== 1 ||
          bytes[body + 18] !== 0
        )
          return;
        channels = bytes[body + 9]!;
        if (channels !== 1 && channels !== 2) return;
      } else if (
        !incomplete &&
        packets === 1 &&
        (size < 8 || bytes.toString("latin1", body, body + 8) !== "OpusTags")
      )
        return;
      if (size !== 255) packets++;
      incomplete = size === 255;
      body += size;
    }
    if (!oggPageHasChecksum(bytes, offset, body)) return;
    const timestamp = bytes.readBigInt64LE(offset + 6);
    const maxSamples = Math.max(0, packets - 2) * 5760;
    if (timestamp === -1n) {
      if (packets !== previousPackets) return;
    } else {
      if (timestamp < BigInt(granule) || timestamp > BigInt(maxSamples)) return;
      granule = Number(timestamp);
    }
    offset = body;
    if (flags & 4) {
      if (
        offset !== bytes.length ||
        incomplete ||
        packets <= 2 ||
        timestamp < 0n
      )
        return;
      return {
        maximumSeconds: Math.ceil(maxSamples / 48000) * channels,
        file: new File([bytes], "recording.ogg", { type: "audio/ogg" }),
      };
    }
  }
}

export function boundedCartesiaRecording(bytes: Buffer<ArrayBuffer>) {
  if (bytes.toString("latin1", 0, 4) === "OggS")
    return boundedOpusRecording(bytes);
  return boundedPcmRecording(bytes);
}

export function calculateCartesiaSttCost(params: {
  durationSeconds: number;
  usdPerCredit: number;
}): FlatOperationCost {
  if (!Number.isFinite(params.durationSeconds) || params.durationSeconds <= 0) {
    throw new Error("Cartesia STT duration must be a positive finite number");
  }
  if (!Number.isFinite(params.usdPerCredit) || params.usdPerCredit <= 0) {
    throw new Error(
      "Cartesia STT credit price must be a positive finite number",
    );
  }

  const rawBaseTotalCost =
    params.durationSeconds *
    CARTESIA_STT_CREDITS_PER_SECOND *
    params.usdPerCredit;
  const baseTotalCost = roundMoney(rawBaseTotalCost);
  const totalCost = roundMoney(rawBaseTotalCost * PLATFORM_MARKUP_MULTIPLIER);

  return {
    baseTotalCost,
    totalCost,
    platformMarkup: roundMoney(
      rawBaseTotalCost * (PLATFORM_MARKUP_MULTIPLIER - 1),
    ),
    matchedEntry: {
      billingSource: "cartesia",
      provider: "cartesia",
      model: "ink-whisper",
      productFamily: "stt",
      chargeType: "generation",
      unit: "second",
      unitPrice: params.usdPerCredit * CARTESIA_STT_CREDITS_PER_SECOND,
      dimensions: {},
      sourceKind: "deployment_account_rate",
      sourceUrl: CARTESIA_PRICING_SOURCE,
    },
  };
}
