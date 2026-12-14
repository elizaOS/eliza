// spec/agent/host/launch.md, "Story: Start the agent from one launch document"; spec/agent/host/launch.md, "The launch frame is one stdin line with the token, the epoch, and the optional credential and storage key"
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchDocument } from "@elizaos/agent";
import type { NativeMessagesPreparationTerms, NativeMessagesReviewTerms } from "../../src/access/auth.vibe";

export function signMessagesReview(terms: NativeMessagesReviewTerms, epoch: number) {
  const key = Buffer.from(messagesReviewTestKey, "base64url");
  const content = [
    "eliza.native.scheduled-messages-review.v1", epoch, terms.ownerId, terms.organizationId, terms.deviceId,
    terms.enrollmentId, terms.ownerGeneration, terms.triggerId, terms.revision, terms.conversationId,
    terms.digest, terms.decision, terms.grantExpiresAt, terms.id, terms.expiresAt,
  ].join("\n");
  return { key: key.toString("base64url"), proof: createHmac("sha256", key).update(content).digest("hex") };
}

export const messagesReviewTestKey = Buffer.alloc(32, 6).toString("base64url");

export function signMessagesPreparation(terms: NativeMessagesPreparationTerms, epoch: number) {
  const content = [
    "eliza.native.scheduled-messages-review-prepare.v2", epoch, terms.ownerId, terms.organizationId, terms.deviceId,
    terms.ownerGeneration, terms.triggerId, terms.revision, terms.conversationId,
    terms.decision, terms.grantExpiresAt, terms.id, terms.expiresAt,
  ].join("\n");
  return createHmac("sha256", Buffer.from(messagesReviewTestKey, "base64url")).update(content).digest("hex");
}

export interface Scratch {
  readonly path: string;
  /** @throws {never} */
  file(name: string): string;
  remove(): Promise<void>;
}

export async function scratchDirectory(prefix: string): Promise<Scratch> {
  const path = await realpath(await mkdtemp(join(tmpdir(), `${prefix}-`)));
  return { path, file: (name) => join(path, name), remove: () => rm(path, { recursive: true, force: true }) };
}

export type Backend =
  | { readonly kind: "cloud"; readonly origin: string; readonly smallModel?: string; readonly largeModel?: string; readonly imageModel?: string }
  | { readonly kind: "ownKey"; readonly baseUrl: string; readonly smallModel: string; readonly largeModel: string; readonly sampling?: { readonly small?: "takes-temperature" | "default-temperature-only"; readonly large?: "takes-temperature" | "default-temperature-only" } }
  | { readonly kind: "none" };

export interface LaunchOptions {
  readonly backend?: Backend;
  readonly name?: string;
  readonly system?: string;
  readonly allowed?: readonly string[];
  readonly load?: readonly string[];
  readonly productPlugin?: string;
  readonly persistMemory?: boolean;
  readonly callerRole?: "owner" | "user";
  readonly timeZone?: string;
  readonly retention?: { readonly days: number; readonly maxRowsPerRoom: number; readonly intervalMinutes: number };
  readonly privacy?: NonNullable<LaunchDocument["privacy"]>;
  readonly google?: { readonly gmailChanges: boolean; readonly calendarEdits: boolean; readonly driveChanges?: boolean };
  readonly workflowWorker?: { readonly runtimeDir: string; readonly executable: string; readonly sha256: string };
  readonly hostContextRevision?: number;
  readonly environment?: Readonly<Record<string, string>>;
  readonly views?: readonly { readonly id: string; readonly label: string; readonly path: string; readonly aliases?: readonly string[] }[];
}

export const account = { userId: "owner-user", organizationId: "owner-org" } as const;

function model(backend: Backend): Record<string, unknown> {
  switch (backend.kind) {
    case "cloud":
      return { backend: "cloud", cloudBaseUrl: backend.origin, smallModel: backend.smallModel ?? "small", largeModel: backend.largeModel ?? "large", imageModel: backend.imageModel ?? "small" };
    case "ownKey":
      return { backend: "own-key", ownKeyBaseUrl: backend.baseUrl, ownKeySmall: backend.smallModel, ownKeyLarge: backend.largeModel, ...(backend.sampling === undefined ? {} : { ownKeySampling: backend.sampling }) };
    case "none":
      return { backend: "none" };
    default: {
      const unhandled: never = backend;
      throw new TypeError(`unknown backend ${JSON.stringify(unhandled)}`);
    }
  }
}

/** @throws {never} */
export function launchDocument(options: LaunchOptions = {}): Record<string, unknown> {
  const backend = options.backend ?? { kind: "none" };
  return {
    schema: 1,
    character: { name: options.name ?? "Eliza", system: options.system ?? "You are a helpful assistant on the owner's device." },
    policy: {
      actions: { allowed: options.allowed ?? ["REPLY", "IGNORE", "NONE"] },
      plugins: { load: options.load ?? [], ...(options.productPlugin === undefined ? {} : { product: options.productPlugin }) },
    },
    model: model(backend),
    ...(backend.kind === "none" ? {} : { account }),
    embeddings: "none",
    persistMemory: options.persistMemory ?? false,
    callerRole: options.callerRole ?? "user",
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    ...(options.retention === undefined ? {} : { retention: options.retention }),
    ...(options.privacy === undefined ? {} : { privacy: options.privacy }),
    ...(options.google === undefined ? {} : { google: options.google }),
    ...(options.workflowWorker === undefined ? {} : { workflowWorker: options.workflowWorker }),
    ...(options.hostContextRevision === undefined ? {} : { hostContextRevision: options.hostContextRevision }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.views === undefined ? {} : { views: options.views }),
  };
}

export async function writeLaunch(scratch: Scratch, document: Record<string, unknown>, name = "launch.json"): Promise<string> {
  const file = scratch.file(name);
  await writeFile(file, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  return file;
}

export interface FrameOptions {
  readonly epoch?: number;
  readonly credential?: { readonly version: number; readonly value: string };
  readonly storageKey?: string;
  readonly nativeMessagesReviewKey?: string;
  readonly nativeMessagesReviewOwnerGeneration?: number;
  readonly nativeScheduledMessages?: { readonly port: number; readonly token: string };
}

export interface LaunchFrame {
  readonly version: 1;
  readonly token: string;
  readonly epoch: number;
  readonly credential?: { readonly version: number; readonly value: string };
  readonly storageKey?: string;
  readonly nativeMessagesReviewKey?: string;
  readonly nativeMessagesReviewOwnerGeneration?: number;
  readonly nativeScheduledMessages?: FrameOptions["nativeScheduledMessages"];
}

/** @throws {never} */
export function launchFrame(options: FrameOptions = {}): LaunchFrame {
  return {
    version: 1,
    token: randomBytes(32).toString("base64url"),
    epoch: options.epoch ?? 1,
    ...(options.credential === undefined ? {} : { credential: options.credential }),
    ...(options.storageKey === undefined ? {} : { storageKey: options.storageKey }),
    ...(options.nativeMessagesReviewKey === undefined ? {} : { nativeMessagesReviewKey: options.nativeMessagesReviewKey }),
    ...(options.nativeMessagesReviewOwnerGeneration === undefined ? {} : { nativeMessagesReviewOwnerGeneration: options.nativeMessagesReviewOwnerGeneration }),
    ...(options.nativeScheduledMessages === undefined ? {} : { nativeScheduledMessages: options.nativeScheduledMessages }),
  };
}
