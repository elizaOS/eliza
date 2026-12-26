import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { asRecord, formatSseFrame } from "./server.ts";

// ---------------------------------------------------------------------------
// 1. Deterministic canned matcher (LLM, tool loops, SSE chunks, QA queries)
// ---------------------------------------------------------------------------

/** Context passed into canned matcher predicates and response factories. */
export interface CannedMatchContext {
  /** 1-based total invocation counter across all rules on this matcher. */
  readonly callCount: number;
  /** 1-based turn number (from `req.turn` when numeric, otherwise equal to `callCount`). */
  readonly turn: number;
  /** 1-based invocation counter for the specific rule being evaluated/matched. */
  readonly ruleCallCount: number;
}

/** Single SSE chunk emitted by {@link formatCannedSseStream}. */
export interface CannedSseChunk {
  readonly event?: string;
  readonly id?: string;
  readonly data: unknown;
}

/** Rule definition for {@link createCannedMatcher}. */
export interface CannedRule<TReq, TRes> {
  readonly id?: string;
  readonly match?: (req: TReq, ctx: CannedMatchContext) => boolean;
  /** Substring or list of substrings (all must appear) matched against extracted request text/messages. */
  readonly textContains?: string | readonly string[];
  /** When true, `textContains` matching is case-sensitive (default: false). */
  readonly caseSensitive?: boolean;
  /** Match against `req.model` (or `req.body.model`). */
  readonly model?: string | RegExp;
  /** Match against declared tools (`req.tool`, `req.tools`) or tool messages in `req.messages`. */
  readonly tool?: string;
  /** Match against `req.path`, `req.pathname`, or `req.url`. */
  readonly path?: string | RegExp;
  /** Match against `ctx.turn` (1-based) or a predicate over `turn`. */
  readonly turn?: number | ((turn: number) => boolean);
  /** Match against `ctx.callCount` (1-based) or a predicate over `callCount`. */
  readonly callCount?: number | ((callCount: number) => boolean);
  /** Response value or dynamic builder. Mutually exclusive with `sequence` (takes precedence if both set). */
  readonly respond?: TRes | ((req: TReq, ctx: CannedMatchContext) => TRes);
  /** Ordered responses yielded on successive hits of this rule (clamps on final element). */
  readonly sequence?: readonly (TRes | ((req: TReq, ctx: CannedMatchContext) => TRes))[];
}

/** Options for {@link createCannedMatcher}. */
export interface CannedMatcherOptions<TReq, TRes> {
  readonly rules: readonly CannedRule<TReq, TRes>[];
  /** When true (default), unmatched requests throw {@link UnmatchedCannedRequestError}. */
  readonly strict?: boolean;
  /** Fallback used only when `strict: false` and no rule matched. */
  readonly fallback?: (req: TReq, ctx: CannedMatchContext) => TRes;
  /** Optional label included in error messages (e.g. `"openai-chat"`). */
  readonly name?: string;
}

/** Recorded hit produced by {@link CannedMatcher.match}. */
export interface CannedMatchRecord<TReq> {
  readonly callCount: number;
  readonly turn: number;
  readonly ruleId: string;
  readonly req: TReq;
}

/** Stateful deterministic request-to-response rule matcher. */
export interface CannedMatcher<TReq, TRes> {
  match(req: TReq): TRes;
  reset(): void;
  readonly callCount: number;
  readonly calls: readonly CannedMatchRecord<TReq>[];
}

/** Error thrown by {@link createCannedMatcher} when `strict: true` and no rule matches. */
export class UnmatchedCannedRequestError extends Error {
  readonly requestSummary: string;
  readonly availableRules: readonly string[];

  constructor(name: string, requestSummary: string, availableRules: readonly string[]) {
    super(
      `Canned matcher "${name}" received an unmatched request (strict mode): ${requestSummary}. ` +
        `Available rules (${availableRules.length}): ${availableRules.join(", ") || "<none>"}`,
    );
    this.name = "UnmatchedCannedRequestError";
    this.requestSummary = requestSummary;
    this.availableRules = availableRules;
  }
}

function collectTextParts(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextParts(item, out);
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;
  for (const field of ["text", "content", "prompt", "input", "query", "message", "system"]) {
    if (field in obj) collectTextParts(obj[field], out);
  }
  if (Array.isArray(obj.messages)) {
    for (const msg of obj.messages) collectTextParts(msg, out);
  }
  if (obj.body !== undefined) collectTextParts(obj.body, out);
}

function extractRequestText(req: unknown): string {
  const parts: string[] = [];
  collectTextParts(req, parts);
  return parts.join("\n");
}

function extractModel(req: unknown): string | undefined {
  const obj = asRecord(req);
  if (!obj) return undefined;
  if (typeof obj.model === "string") return obj.model;
  const body = asRecord(obj.body);
  return typeof body?.model === "string" ? body.model : undefined;
}

function extractPath(req: unknown): string | undefined {
  const obj = asRecord(req);
  if (!obj) return undefined;
  if (typeof obj.pathname === "string") return obj.pathname;
  if (typeof obj.path === "string") return obj.path;
  if (typeof obj.url === "string") return obj.url;
  return undefined;
}

function extractTools(req: unknown): readonly string[] {
  const names = new Set<string>();
  const inspect = (obj: Record<string, unknown> | undefined): void => {
    if (!obj) return;
    if (typeof obj.tool === "string") names.add(obj.tool);
    if (Array.isArray(obj.tools)) {
      for (const entry of obj.tools) {
        if (typeof entry === "string") {
          names.add(entry);
        } else {
          const rec = asRecord(entry);
          if (typeof rec?.name === "string") names.add(rec.name);
          const fn = asRecord(rec?.function);
          if (typeof fn?.name === "string") names.add(fn.name);
        }
      }
    }
    if (Array.isArray(obj.messages)) {
      for (const msg of obj.messages) {
        const rec = asRecord(msg);
        if (!rec) continue;
        if (rec.role === "tool" && typeof rec.name === "string") names.add(rec.name);
        if (Array.isArray(rec.tool_calls)) {
          for (const call of rec.tool_calls) {
            const fn = asRecord(asRecord(call)?.function);
            if (typeof fn?.name === "string") names.add(fn.name);
          }
        }
      }
    }
  };
  const top = asRecord(req);
  inspect(top);
  inspect(asRecord(top?.body));
  return [...names];
}

function extractTurn(req: unknown, callCount: number): number {
  const obj = asRecord(req);
  if (typeof obj?.turn === "number" && Number.isFinite(obj.turn)) return obj.turn;
  return callCount;
}

function describeRule<TReq, TRes>(rule: CannedRule<TReq, TRes>, index: number): string {
  if (rule.id) return rule.id;
  const parts: string[] = [];
  if (rule.path !== undefined) parts.push(`path=${String(rule.path)}`);
  if (rule.model !== undefined) parts.push(`model=${String(rule.model)}`);
  if (rule.tool !== undefined) parts.push(`tool=${rule.tool}`);
  if (rule.textContains !== undefined) {
    const needles = Array.isArray(rule.textContains) ? rule.textContains : [rule.textContains];
    parts.push(`textContains=${JSON.stringify(needles)}`);
  }
  if (rule.turn !== undefined) parts.push(`turn=${typeof rule.turn === "function" ? "<fn>" : String(rule.turn)}`);
  if (rule.callCount !== undefined) {
    parts.push(`callCount=${typeof rule.callCount === "function" ? "<fn>" : String(rule.callCount)}`);
  }
  if (rule.match) parts.push("match=<fn>");
  return parts.length > 0 ? `rule[${index}](${parts.join(", ")})` : `rule[${index}]`;
}

function summarizeRequest(req: unknown, callCount: number, turn: number): string {
  const parts: string[] = [`callCount=${callCount}`, `turn=${turn}`];
  const reqPath = extractPath(req);
  if (reqPath) parts.push(`path=${JSON.stringify(reqPath)}`);
  const model = extractModel(req);
  if (model) parts.push(`model=${JSON.stringify(model)}`);
  const tools = extractTools(req);
  if (tools.length > 0) parts.push(`tools=${JSON.stringify(tools)}`);
  const text = extractRequestText(req).trim();
  if (text) {
    const preview = text.length > 120 ? `${text.slice(0, 120)}...` : text;
    parts.push(`text=${JSON.stringify(preview)}`);
  }
  return parts.join(", ");
}

function matchesStringOrRegExp(pattern: string | RegExp, value: string | undefined): boolean {
  if (value === undefined) return false;
  if (typeof pattern === "string") return value === pattern;
  pattern.lastIndex = 0;
  return pattern.test(value);
}

/** Create a deterministic rule-table matcher for LLM/tool/API QA fixtures. */
export function createCannedMatcher<TReq, TRes>(options: CannedMatcherOptions<TReq, TRes>): CannedMatcher<TReq, TRes> {
  const strict = options.strict ?? true;
  const matcherName = options.name ?? "canned";
  let totalCalls = 0;
  const ruleHits = new Map<number, number>();
  const callHistory: CannedMatchRecord<TReq>[] = [];

  const evalResponder = (
    responder: TRes | ((req: TReq, ctx: CannedMatchContext) => TRes),
    req: TReq,
    ctx: CannedMatchContext,
  ): TRes => {
    return typeof responder === "function" ? (responder as (r: TReq, c: CannedMatchContext) => TRes)(req, ctx) : responder;
  };

  return {
    get callCount(): number {
      return totalCalls;
    },
    get calls(): readonly CannedMatchRecord<TReq>[] {
      return callHistory;
    },
    reset(): void {
      totalCalls = 0;
      ruleHits.clear();
      callHistory.length = 0;
    },
    match(req: TReq): TRes {
      const nextCall = totalCalls + 1;
      const turn = extractTurn(req, nextCall);
      const reqText = extractRequestText(req);
      const reqModel = extractModel(req);
      const reqPath = extractPath(req);
      const reqTools = extractTools(req);

      for (let i = 0; i < options.rules.length; i += 1) {
        const rule = options.rules[i]!;
        const priorHits = ruleHits.get(i) ?? 0;
        const ctx: CannedMatchContext = {
          callCount: nextCall,
          turn,
          ruleCallCount: priorHits + 1,
        };

        if (rule.path !== undefined && !matchesStringOrRegExp(rule.path, reqPath)) continue;
        if (rule.model !== undefined && !matchesStringOrRegExp(rule.model, reqModel)) continue;
        if (rule.tool !== undefined && !reqTools.includes(rule.tool)) continue;
        if (rule.turn !== undefined) {
          const ok = typeof rule.turn === "function" ? rule.turn(turn) : rule.turn === turn;
          if (!ok) continue;
        }
        if (rule.callCount !== undefined) {
          const ok = typeof rule.callCount === "function" ? rule.callCount(nextCall) : rule.callCount === nextCall;
          if (!ok) continue;
        }
        if (rule.textContains !== undefined) {
          const needles = Array.isArray(rule.textContains) ? rule.textContains : [rule.textContains];
          const haystack = rule.caseSensitive ? reqText : reqText.toLowerCase();
          const allFound = needles.every((needle) =>
            haystack.includes(rule.caseSensitive ? needle : needle.toLowerCase()),
          );
          if (!allFound) continue;
        }
        if (rule.match && !rule.match(req, ctx)) continue;

        totalCalls = nextCall;
        ruleHits.set(i, priorHits + 1);
        const ruleId = describeRule(rule, i);
        callHistory.push({ callCount: nextCall, turn, ruleId, req });

        if (rule.respond !== undefined) {
          return evalResponder(rule.respond, req, ctx);
        }
        if (rule.sequence && rule.sequence.length > 0) {
          const idx = Math.min(priorHits, rule.sequence.length - 1);
          return evalResponder(rule.sequence[idx]!, req, ctx);
        }
        throw new Error(`Canned rule "${ruleId}" matched but defines neither "respond" nor non-empty "sequence"`);
      }

      if (strict) {
        const available = options.rules.map((rule, idx) => describeRule(rule, idx));
        throw new UnmatchedCannedRequestError(matcherName, summarizeRequest(req, nextCall, turn), available);
      }

      totalCalls = nextCall;
      const ctx: CannedMatchContext = { callCount: nextCall, turn, ruleCallCount: 1 };
      callHistory.push({ callCount: nextCall, turn, ruleId: "<fallback>", req });
      if (options.fallback) return options.fallback(req, ctx);
      return undefined as TRes;
    },
  };
}

/** Serialize an ordered sequence of SSE chunks into an `text/event-stream` wire payload (optionally terminated with `[DONE]`). */
export function formatCannedSseStream(chunks: readonly CannedSseChunk[], options?: { readonly doneSentinel?: boolean }): string {
  let out = "";
  for (const chunk of chunks) {
    out += formatSseFrame(chunk);
  }
  if (options?.doneSentinel) {
    out += formatSseFrame({ data: "[DONE]" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Deterministic valid PNG generator (zero external deps, node:zlib + CRC32)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** Compute standard IEEE 802.3 CRC-32 checksum over one or more buffers. */
export function crc32(buffers: readonly Uint8Array[]): number {
  let crc = 0xffffffff;
  for (const buf of buffers) {
    for (let i = 0; i < buf.length; i += 1) {
      crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  if (typeBuf.byteLength !== 4) throw new Error(`PNG chunk type must be 4 ASCII bytes, got "${type}"`);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Options for {@link createPngFixture}. */
export interface PngFixtureOptions {
  readonly width?: number;
  readonly height?: number;
  /** RGBA pixel color `[r, g, b, a]` with values 0-255 (default: `[64, 128, 224, 255]`). */
  readonly rgba?: readonly [number, number, number, number];
  /** Optional subtle grid overlay for deterministic map tiles (default: false). */
  readonly grid?: boolean;
}

/** Generate a 100% spec-compliant valid PNG image buffer using `node:zlib` `deflateSync` + CRC-32. */
export function createPngFixture(options?: PngFixtureOptions): Buffer {
  const width = options?.width ?? 16;
  const height = options?.height ?? 16;
  if (!Number.isInteger(width) || width < 1 || width > 4096) {
    throw new Error(`PNG width must be an integer between 1 and 4096, got ${width}`);
  }
  if (!Number.isInteger(height) || height < 1 || height > 4096) {
    throw new Error(`PNG height must be an integer between 1 and 4096, got ${height}`);
  }
  const rgba = options?.rgba ?? [64, 128, 224, 255];
  const r = Math.max(0, Math.min(255, Math.round(rgba[0])));
  const g = Math.max(0, Math.min(255, Math.round(rgba[1])));
  const b = Math.max(0, Math.min(255, Math.round(rgba[2])));
  const a = Math.max(0, Math.min(255, Math.round(rgba[3])));
  const grid = options?.grid ?? false;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth: 8 bits per channel
  ihdr[9] = 6; // color type: 6 (RGBA)
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type 0 (None)
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      const onGrid = grid && (x === 0 || y === 0 || x % 16 === 0 || y % 16 === 0);
      raw[px] = onGrid ? Math.max(0, r - 28) : r;
      raw[px + 1] = onGrid ? Math.max(0, g - 28) : g;
      raw[px + 2] = onGrid ? Math.max(0, b - 28) : b;
      raw[px + 3] = a;
    }
  }

  const compressed = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 3. Deterministic WAV / PCM16 audio & voice transcript map (zero external deps)
// ---------------------------------------------------------------------------

/** Options for {@link pcm16Tone}. */
export interface Pcm16ToneOptions {
  readonly durationMs?: number;
  readonly sampleRate?: number;
  readonly frequencyHz?: number;
  readonly amplitude?: number;
}

/** Generate mono signed 16-bit little-endian PCM audio bytes for a deterministic sine tone. */
export function pcm16Tone(options?: Pcm16ToneOptions): Buffer {
  const durationMs = options?.durationMs ?? 250;
  const sampleRate = options?.sampleRate ?? 16_000;
  const frequencyHz = options?.frequencyHz ?? 440;
  const amplitude = Math.max(0, Math.min(1, options?.amplitude ?? 0.25));

  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error(`durationMs must be a positive number, got ${durationMs}`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 192_000) {
    throw new Error(`sampleRate must be an integer between 1000 and 192000, got ${sampleRate}`);
  }

  const totalSamples = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const pcm = Buffer.alloc(totalSamples * 2);
  const scale = amplitude * 32_767;
  for (let i = 0; i < totalSamples; i += 1) {
    const sample = frequencyHz <= 0 ? 0 : Math.round(Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * scale);
    pcm.writeInt16LE(Math.max(-32_768, Math.min(32_767, sample)), i * 2);
  }
  return pcm;
}

/** Options for {@link createWavFixture}. */
export interface WavFixtureOptions extends Pcm16ToneOptions {
  readonly channels?: number;
  /** Optional deterministic transcript embedded in a RIFF `LIST`/`INFO`/`ICMT` chunk. */
  readonly transcriptTag?: string;
}

function buildInfoListChunk(transcriptTag: string): Buffer {
  const textBytes = Buffer.from(`${transcriptTag}\0`, "utf8");
  const pad = textBytes.byteLength % 2 === 1 ? 1 : 0;
  const icmt = Buffer.alloc(8 + textBytes.byteLength + pad);
  icmt.write("ICMT", 0, "ascii");
  icmt.writeUInt32LE(textBytes.byteLength, 4);
  textBytes.copy(icmt, 8);

  const listPayload = Buffer.concat([Buffer.from("INFO", "ascii"), icmt]);
  const listHeader = Buffer.alloc(8);
  listHeader.write("LIST", 0, "ascii");
  listHeader.writeUInt32LE(listPayload.byteLength, 4);
  return Buffer.concat([listHeader, listPayload]);
}

function buildWavFromMonoPcm(monoPcm: Buffer, options?: WavFixtureOptions): Buffer {
  const sampleRate = options?.sampleRate ?? 16_000;
  const channels = options?.channels ?? 1;
  if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
    throw new Error(`channels must be 1 or 2, got ${channels}`);
  }
  let pcm = monoPcm;
  if (channels === 2) {
    const sampleCount = monoPcm.byteLength / 2;
    pcm = Buffer.alloc(sampleCount * 4);
    for (let i = 0; i < sampleCount; i += 1) {
      const sample = monoPcm.readInt16LE(i * 2);
      pcm.writeInt16LE(sample, i * 4);
      pcm.writeInt16LE(sample, i * 4 + 2);
    }
  }

  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataPad = pcm.byteLength % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  const infoChunk = options?.transcriptTag !== undefined ? buildInfoListChunk(options.transcriptTag) : Buffer.alloc(0);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write("fmt ", 0, "ascii");
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8);
  fmtChunk.writeUInt16LE(channels, 10);
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(byteRate, 16);
  fmtChunk.writeUInt16LE(blockAlign, 20);
  fmtChunk.writeUInt16LE(bitsPerSample, 22);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(pcm.byteLength, 4);

  const bodySize = 4 + fmtChunk.byteLength + dataHeader.byteLength + pcm.byteLength + dataPad.byteLength + infoChunk.byteLength;
  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, "ascii");
  riffHeader.writeUInt32LE(bodySize, 4);
  riffHeader.write("WAVE", 8, "ascii");

  return Buffer.concat([riffHeader, fmtChunk, dataHeader, pcm, dataPad, infoChunk]);
}

/** Generate a valid RIFF/WAVE PCM16 audio buffer with optional RIFF `INFO/ICMT` transcript tag. */
export function createWavFixture(options?: WavFixtureOptions): Buffer {
  const channels = options?.channels ?? 1;
  if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
    throw new Error(`channels must be 1 or 2, got ${channels}`);
  }
  return buildWavFromMonoPcm(pcm16Tone(options), options);
}

/** Extract an embedded RIFF `LIST`/`INFO`/`ICMT` transcript tag from a WAV buffer, if present. */
export function extractWavTranscriptTag(wav: Uint8Array): string | undefined {
  const buf = Buffer.isBuffer(wav) ? wav : Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  if (buf.byteLength < 12) return undefined;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return undefined;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.byteLength, dataStart + size);
    if (id === "LIST" && dataEnd - dataStart >= 4 && buf.toString("ascii", dataStart, dataStart + 4) === "INFO") {
      let inner = dataStart + 4;
      while (inner + 8 <= dataEnd) {
        const subId = buf.toString("ascii", inner, inner + 4);
        const subSize = buf.readUInt32LE(inner + 4);
        const subStart = inner + 8;
        const subEnd = Math.min(dataEnd, subStart + subSize);
        if (subId === "ICMT") {
          return buf.toString("utf8", subStart, subEnd).replace(/\0+$/, "");
        }
        inner = subStart + subSize + (subSize % 2);
      }
    }
    offset = dataStart + size + (size % 2);
  }
  return undefined;
}

/** Entry returned by {@link VoiceTranscriptMap.register}. */
export interface VoiceTranscriptEntry {
  readonly transcript: string;
  readonly wav: Buffer;
  readonly pcm: Buffer;
  readonly wavHash: string;
  readonly pcmHash: string;
}

/** Deterministic bidirectional STT/TTS lookup table without heavy ML models. */
export interface VoiceTranscriptMap {
  register(transcript: string, options?: Omit<WavFixtureOptions, "transcriptTag">): VoiceTranscriptEntry;
  synthesize(transcript: string, options?: Omit<WavFixtureOptions, "transcriptTag">): Buffer;
  transcribe(audio: Uint8Array): string | undefined;
  entries(): readonly { readonly transcript: string; readonly wavHash: string; readonly pcmHash: string }[];
  clear(): void;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function deterministicFrequency(transcript: string): number {
  const hash = createHash("sha256").update(transcript, "utf8").digest();
  // Map hash to an audible, distinct deterministic frequency in [260, 860] Hz.
  return 260 + (hash.readUInt16BE(0) % 601);
}

/** Create a deterministic STT/TTS voice transcript map backed by WAV/PCM16 hashes and RIFF `ICMT` tags. */
export function createVoiceTranscriptMap(initialTranscripts?: readonly string[]): VoiceTranscriptMap {
  const byTranscript = new Map<string, VoiceTranscriptEntry>();
  // A hash two transcripts share (one tone, two names) names neither: null, so transcribe does not
  // answer with whichever registered last. The WAV still carries its own transcript tag.
  const byHash = new Map<string, string | null>();
  const remember = (hash: string, transcript: string) => {
    const held = byHash.get(hash);
    byHash.set(hash, held === undefined || held === transcript ? transcript : null);
  };

  const register = (transcript: string, options?: Omit<WavFixtureOptions, "transcriptTag">): VoiceTranscriptEntry => {
    const toneOpts: WavFixtureOptions = {
      durationMs: options?.durationMs ?? 200,
      sampleRate: options?.sampleRate ?? 16_000,
      frequencyHz: options?.frequencyHz ?? deterministicFrequency(transcript),
      amplitude: options?.amplitude ?? 0.25,
      channels: options?.channels ?? 1,
      transcriptTag: transcript,
    };
    const pcm = pcm16Tone(toneOpts);
    const wav = buildWavFromMonoPcm(pcm, toneOpts);
    const wavHash = sha256Hex(wav);
    const pcmHash = sha256Hex(pcm);
    const entry: VoiceTranscriptEntry = { transcript, wav, pcm, wavHash, pcmHash };
    byTranscript.set(transcript, entry);
    remember(wavHash, transcript);
    remember(pcmHash, transcript);
    return entry;
  };

  if (initialTranscripts) {
    for (const transcript of initialTranscripts) register(transcript);
  }

  return {
    register,
    synthesize(transcript: string, options?: Omit<WavFixtureOptions, "transcriptTag">): Buffer {
      const existing = byTranscript.get(transcript);
      if (existing && !options) return Buffer.from(existing.wav);
      return Buffer.from(register(transcript, options).wav);
    },
    transcribe(audio: Uint8Array): string | undefined {
      const hit = byHash.get(sha256Hex(audio));
      if (hit) return hit;
      if (hit === null) return undefined;
      return extractWavTranscriptTag(audio);
    },
    entries(): readonly { readonly transcript: string; readonly wavHash: string; readonly pcmHash: string }[] {
      return [...byTranscript.values()].map(({ transcript, wavHash, pcmHash }) => ({
        transcript,
        wavHash,
        pcmHash,
      }));
    },
    clear(): void {
      byTranscript.clear();
      byHash.clear();
    },
  };
}
