// A repository's image: the saved copy of one warmed box that the provider
// starts new boxes from (a boat template). It is refreshed when the boxes
// have moved on from it: a save runs detached after a green run, at most
// every six hours. A save that fails is said by the next run, and leaves the
// image before it in use: every save has a name of its own, and the image it
// replaces is kept, so a worse one can be undone by recording it again, until
// the next save removes it. Laptop side.
//
//   remote.json providers.<name>.templates.<repoKey>       snapshot name, including for older clients
//   remote.json providers.<name>.templateFacts.<repoKey>   ImageFacts for that named snapshot
//   <cache>/image/<provider>.<repoKey>.json            SaveState: the last save and how it ended
//   <cache>/facts/<worktreeKey>.json                   BoxFacts of the worktree's box after its last green run
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { isBoxFacts, type BoxFacts, type Sealed } from "./adopt.ts";
import { loadMachine, readState, saveMachine, withLocalLock, writeState, type MachineConfig, type Worktree } from "./machine.ts";
import type { Box, Provider } from "./ssh.ts";

const HOUR_MS = 3_600_000;
/** An image this many spec results behind its box, or behind by this share of its own, is stale. */
const SPEC_BEHIND = 500;
const SPEC_BEHIND_SHARE = 0.2;
const MAX_AGE_MS = 72 * HOUR_MS;
/** At most one save per repository in this long, however far the boxes move. */
const SAVE_EVERY_MS = 6 * HOUR_MS;
/** How long after a save started, or failed, before the next one may start. */
const RETRY_MS = HOUR_MS;
/** How long after a save found the box busy before the next one may start. */
const BUSY_RETRY_MS = 10 * 60_000;
/** boat keeps names of up to 60 characters. */
const NAME_LENGTH = 60;

/** What a saved image holds, recorded when it was saved. */
export interface ImageFacts extends BoxFacts {
  /** The provider's name for the image; each save has its own. */
  readonly name: string;
  /** ISO time; "" for an image saved before images had facts. */
  readonly savedAt: string;
}

export type Stale = "none" | "unknown" | "node" | "setup" | "provision" | "spec" | "age";
export type ImageDebt = { readonly kind: "fresh" } | { readonly kind: "stale"; readonly why: Stale };

interface SaveState {
  /** When the last save started, moved back when it found the box busy; 0 before the first. */
  readonly attemptAt: number;
  readonly failure: { readonly at: number; readonly error: string; readonly told: boolean } | null;
  /** Images to remove: the one a save is making until it is recorded, and older ones a save could not remove. */
  readonly retired: readonly string[];
  /** The image the recorded one replaced: kept until the next save. */
  readonly kept: string | null;
  /** The image the last save recorded; the next save removes it when it is neither recorded nor kept any more (an undo replaced it). */
  readonly saved: string | null;
}

const IDLE: SaveState = { attemptAt: 0, failure: null, retired: [], kept: null, saved: null };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stateKey = (provider: string, repoKey: string) => `${provider}.${repoKey}`;

export function imageText(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim() : "";
}

function nodeText(value: string): string {
  return imageText(value).replace(/^v/i, "");
}

function savedAtText(value: string): number {
  const text = imageText(value);
  return /^\d+$/.test(text) ? Number(text) : Date.parse(text);
}
const readSave = (key: string): SaveState => ({ ...IDLE, ...readState<Partial<SaveState>>("image", key) });

/**
 * Pure. Stale when there is no image, when it was saved before images had
 * facts, when Node, setup or provision differ, when the box holds 500 more
 * spec results than the image or a fifth more, or when the image is older
 * than three days.
 */
export function debt(image: ImageFacts | null, box: BoxFacts, now: number): ImageDebt {
  const stale = (why: Stale): ImageDebt => ({ kind: "stale", why });
  if (!image) return stale("none");
  const savedAt = savedAtText(image.savedAt);
  if (Number.isNaN(savedAt)) return stale("unknown");
  if (nodeText(image.node) !== nodeText(box.node)) return stale("node");
  if (imageText(image.setup) !== imageText(box.setup)) return stale("setup");
  if (imageText(image.provision) !== imageText(box.provision)) return stale("provision");
  if (box.specResults - image.specResults >= SPEC_BEHIND || box.specResults > image.specResults * (1 + SPEC_BEHIND_SHARE)) return stale("spec");
  return now - savedAt > MAX_AGE_MS ? stale("age") : { kind: "fresh" };
}

/**
 * Pure. Why a save of `box` should start now, or null: the image is stale,
 * none was saved in the last six hours, and the box's depot can stand in for
 * the image's. Boxes keep their depot under the laptop's home path when they
 * can mirror it; a box that could not never replaces the image of one that
 * could, which is the one most new boxes can use.
 */
export function saveDue(image: ImageFacts | null, box: BoxFacts, now: number, home: string): Stale | null {
  const due = debt(image, box, now);
  if (due.kind === "fresh") return null;
  const shared = (depot: string) => depot.startsWith(`${home}${path.sep}`);
  if (image && now - (savedAtText(image.savedAt) || 0) < SAVE_EVERY_MS) return null;
  return image && shared(image.depot) && !shared(box.depot) ? null : due.why;
}

/** The repository's image as remote.json records it; null when it has none. */
export function imageOf(machine: MachineConfig, provider: string, repoKey: string): ImageFacts | null {
  const plainKey = (record: Record<string, unknown> | undefined, key: string) => record ? Object.entries(record).find(([name]) => imageText(name).toLowerCase() === imageText(key).toLowerCase())?.[1] : undefined;
  const entry = plainKey(machine.providers as Record<string, unknown>, provider) as MachineConfig["providers"][string] | undefined;
  if (imageText(entry?.kind).toLowerCase() !== "boat") return null;
  const template: unknown = plainKey(entry.templates as Record<string, unknown> | undefined, repoKey);
  const facts: unknown = plainKey(entry.templateFacts as Record<string, unknown> | undefined, repoKey);
  const specCount = (value: unknown) => { const count = Number(value); return Number.isFinite(count) && count >= 0 ? count : 0; };
  const saved = typeof template === "string" && isRecord(facts) && imageText(facts.name) === imageText(template) ? { ...facts, specResults: specCount(facts.specResults) } : template;
  const text = (value: unknown) => imageText(value);
  if (typeof saved === "string" && imageText(saved)) return { name: imageText(saved), savedAt: "", setup: "", provision: "", node: "", specResults: 0, depot: "" };
  if (!isRecord(saved) || typeof saved.name !== "string" || !imageText(saved.name)) return null;
  return {
    name: imageText(saved.name), savedAt: text(saved.savedAt), setup: text(saved.setup), provision: text(saved.provision), node: nodeText(text(saved.node)),
    specResults: specCount(saved.specResults), depot: text(saved.depot),
  };
}

/** Records the repository's image in remote.json, or forgets it (null), unless `only` names another image than the one recorded. */
export function recordImage(provider: string, repoKey: string, image: ImageFacts | null, only?: string): Promise<void> {
  return withLocalLock("machine-config", () => {
    const machine = loadMachine();
    const entry = machine.providers[provider];
    if (entry?.kind !== "boat" || (only !== undefined && imageOf(machine, provider, repoKey)?.name !== only)) return Promise.resolve();
    const templates = Object.keys(entry.templates ?? {}).flatMap((repo) => {
      const previous = repo === repoKey ? null : imageOf(machine, provider, repo);
      return previous ? [[repo, previous] as const] : [];
    });
    if (image) templates.push([repoKey, image]);
    entry.templates = Object.fromEntries(templates.map(([repo, saved]) => [repo, saved.name]));
    entry.templateFacts = Object.fromEntries(templates.filter(([, saved]) => saved.savedAt));
    saveMachine(machine);
    return Promise.resolve();
  });
}

/** A name no earlier save of the repository has: the repository's key and the time, in what boat accepts (lowercase letters, digits and dashes) and within its length. */
export function imageName(repoKey: string, now: number): string {
  const stamp = Math.floor(now / 1000).toString(36);
  return `vs-${repoKey.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, NAME_LENGTH - stamp.length - 4)}-${stamp}`;
}

const ago = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 120 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};

const BEHIND: Record<Exclude<Stale, "none">, (image: ImageFacts, box: BoxFacts) => string> = {
  unknown: () => "it was saved by an older vibestack",
  node: (image, box) => `it has Node ${image.node}, this box ${box.node}`,
  setup: () => "this box ran setup on other inputs",
  provision: () => "this box was provisioned differently",
  spec: (image, box) => `this box holds ${box.specResults - image.specResults} more spec results`,
  age: () => "it is more than 3 days old",
};

const reason = (why: Stale, image: ImageFacts | null, box: BoxFacts) => (why === "none" || !image ? "it has none yet" : BEHIND[why](image, box));

/** Saves the image in a process of its own: a snapshot takes minutes, and the agent waits on this command's exit. */
function saveLater(worktree: Worktree) {
  const cli = path.join(import.meta.dirname, import.meta.filename.endsWith(".js") ? "cli.js" : "cli.ts");
  spawn(process.execPath, [cli, "template", "--if-stale"], { cwd: worktree.path, detached: true, stdio: "ignore" }).unref();
}

export interface AfterRun {
  readonly provider: Pick<Provider, "name" | "images">;
  readonly worktree: Worktree;
  /** What the box held when the run ended. */
  readonly facts: BoxFacts;
  readonly say: (text: string) => void;
  readonly now?: number;
  readonly start?: (worktree: Worktree) => void;
}

/**
 * After a run that exited 0. Says the last save's failure, once. Starts a
 * detached save when the image is stale, none was saved in the last six hours
 * and none was started, or failed, in the last hour.
 */
export function afterRun({ provider, worktree, facts, say, now = Date.now(), start = saveLater }: AfterRun): void {
  if (!provider.images) return;
  writeState("facts", worktree.key, facts);
  const key = stateKey(provider.name, worktree.repoKey);
  let state = readSave(key);
  const image = imageOf(loadMachine(), provider.name, worktree.repoKey);
  if (state.failure && !state.failure.told) {
    say(`the last save of this repository's image failed ${ago(now - state.failure.at)} ago: ${state.failure.error}. New boxes start from ${image ? "the image before it" : "nothing"}; ` +
      "the next save starts after a green run in an hour, and `vibestack-remote template --refresh` saves now");
    state = { ...state, failure: { ...state.failure, told: true } };
    writeState("image", key, state);
  }
  const why = now - state.attemptAt < RETRY_MS ? null : saveDue(image, facts, now, os.homedir());
  if (!why) return;
  writeState("image", key, { ...state, attemptAt: now });
  start(worktree);
  say(`saving this box as the repository's image in the background (${reason(why, image, facts)}); new worktrees start from it`);
}

export interface SaveWant {
  readonly provider: Pick<Provider, "name" | "images">;
  readonly worktree: Worktree;
  /** Reaches the worktree's box and seals it (`box.ts seal`). */
  readonly seal: () => Promise<{ readonly box: Box; readonly sealed: Sealed }>;
  /** False for the detached save after a run: only when a save is still due once the box is sealed. */
  readonly force: boolean;
  readonly now?: () => number;
}

export type Saved =
  | { readonly kind: "saved"; readonly image: ImageFacts; readonly replaced: string | null; readonly snapshotMs: number }
  | { readonly kind: "fresh"; readonly image: ImageFacts }
  | { readonly kind: "busy"; readonly jobs: number };

/**
 * Seals the box, saves it under a new name, records the image, keeps the one
 * it replaces and removes the one kept before. One at a time per repository on
 * this machine. A
 * failure anywhere is recorded for the next run to say, and thrown; the image
 * recorded before stays in use. A box with jobs still writing is not saved:
 * a green run ten minutes on tries again.
 */
export function saveImage({ provider, worktree, seal, force, now = Date.now }: SaveWant): Promise<Saved> {
  const { images } = provider;
  if (!images) return Promise.reject(new Error(`${provider.name} boxes are always on and keep their own state; they have no image`));
  const key = stateKey(provider.name, worktree.repoKey);
  return withLocalLock(`image-${worktree.repoKey}`, async () => {
    const started = now();
    const before = readSave(key);
    let pending: string[] = [];
    try {
      const previous = imageOf(loadMachine(), provider.name, worktree.repoKey);
      const { box, sealed } = await seal();
      if (!sealed.facts) {
        writeState("image", key, { ...before, attemptAt: started - RETRY_MS + BUSY_RETRY_MS } satisfies SaveState);
        return { kind: "busy", jobs: sealed.busy };
      }
      if (!force && previous && !saveDue(previous, sealed.facts, started, os.homedir())) return { kind: "fresh", image: previous };
      const image: ImageFacts = { name: imageName(worktree.repoKey, started), savedAt: new Date(started).toISOString(), ...sealed.facts };
      pending = [image.name];
      writeState("image", key, { ...before, attemptAt: started, retired: [...before.retired, image.name] } satisfies SaveState);
      const snapshotStarted = now();
      await images.save(box, image.name);
      const snapshotMs = now() - snapshotStarted;
      await recordImage(provider.name, worktree.repoKey, image);
      pending = [];
      const kept = previous?.name ?? null;
      const old = [...new Set([...before.retired, ...[before.kept, before.saved].filter((name) => name !== null && name !== undefined)])].filter((name) => name !== image.name && name !== kept);
      const existing = old.length ? await images.list().catch(() => old) : [];
      const retired: string[] = [];
      for (const name of old.filter((candidate) => existing.includes(candidate))) await images.remove(name).catch(() => retired.push(name));
      writeState("image", key, { attemptAt: started, failure: null, retired, kept, saved: image.name } satisfies SaveState);
      return { kind: "saved", image, replaced: previous?.name ?? null, snapshotMs };
    } catch (error) {
      const failure = { at: now(), error: (error as Error).message.trim().split("\n")[0] ?? "unknown error", told: false };
      writeState("image", key, { ...before, attemptAt: started, failure, retired: [...before.retired, ...pending] } satisfies SaveState);
      throw error;
    }
  });
}

/** For `status` and `doctor`: the repository's image, its age and whether this worktree's box has moved on from it, and the last save's failure if it failed. */
export function describeImage(provider: string, worktree: Pick<Worktree, "key" | "repoKey">, now = Date.now()): { readonly line: string; readonly failure: string | null } {
  const image = imageOf(loadMachine(), provider, worktree.repoKey);
  const { failure } = readSave(stateKey(provider, worktree.repoKey));
  const held: unknown = readState("facts", worktree.key);
  const box = isBoxFacts(held) ? held : null;
  const due = image && debt(image, box ?? image, now);
  const line = !image ? "none yet; saved after this repository's next green run"
    : `${image.name}${image.savedAt ? `, saved ${ago(now - Date.parse(image.savedAt))} ago` : ""}; ` +
      (due?.kind === "stale" ? `behind (${reason(due.why, image, box ?? image)}): refreshed after a green run` : box ? "up to date with this worktree's box" : "not yet compared with this worktree's box");
  return { line, failure: failure ? `the last save failed ${ago(now - failure.at)} ago: ${failure.error}` : null };
}
