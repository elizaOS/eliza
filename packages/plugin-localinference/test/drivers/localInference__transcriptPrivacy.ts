// spec/localInference/transcriptPrivacy.md, "Story: Share a transcript only as its consent allows"; spec/localInference/transcriptPrivacy.md, "Capture consent is recorded once and never changes afterwards"; spec/localInference/transcriptPrivacy.md, "Redaction makes a variant and never changes the original"; spec/localInference/transcriptPrivacy.md, "A transcript is shared only when its capture consent was granted or not required"; spec/localInference/transcriptPrivacy.md, "The full transcript is shared only by an admin; the redacted one by its owner or an admin"; spec/localInference/transcriptPrivacy.md, "Only an admin shares with the whole meeting, and only the redacted transcript"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__transcriptPrivacy.conformance.ts";
import type { Event, TranscriptPrivacy } from "../../gen/localInference__transcriptPrivacy.ts";
import { openTranscriptPrivacy, type TranscriptPrivacyApi } from "../../src/transcript-privacy.vibe";

interface Entity {
  readonly api: TranscriptPrivacyApi;
  detailsFound: boolean;
  audioVerified: boolean;
}

const entities = new Map<string, Entity>();

function entityOf(key: string): Entity {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const holder = { detailsFound: false, audioVerified: false };
  const api = Effect.runSync(openTranscriptPrivacy(
    { id: `transcript-${key}`, text: "Meeting notes", audio: new Uint8Array([1, 2, 3, 4]) },
    {
      redactText: (text) => Effect.sync(() => ({
        text: holder.detailsFound ? "[REDACTED]" : text,
        detailsFound: holder.detailsFound,
      })),
      redactAudio: (audio) => Effect.sync(() => ({
        audio: holder.audioVerified ? new Uint8Array(audio.length) : undefined,
        verified: holder.audioVerified,
      })),
    },
  ));
  const made: Entity = {
    api,
    get detailsFound() { return holder.detailsFound; },
    set detailsFound(value) { holder.detailsFound = value; },
    get audioVerified() { return holder.audioVerified; },
    set audioVerified(value) { holder.audioVerified = value; },
  };
  entities.set(key, made);
  return made;
}

function runAttempt<A, E>(work: Effect.Effect<A, E>): "accepted" | "refused" {
  return Effect.runSync(work.pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
}

function dispatchEvent(key: string, event: Event): "accepted" | "refused" {
  const entity = entityOf(key);
  switch (event.type) {
    case "recordConsent":
      return runAttempt(entity.api.recordConsent(event.consent));
    case "redactTranscript":
      entity.detailsFound = event.detailsFound;
      entity.audioVerified = event.audioVerified;
      return runAttempt(entity.api.redact(event.requester));
    case "shareTranscript":
      entity.detailsFound = event.detailsFound;
      entity.audioVerified = event.audioVerified;
      return runAttempt(entity.api.share(event.requester, event.grantee, event.mode));
    case "redactForAll":
      entity.detailsFound = event.detailsFound;
      entity.audioVerified = event.audioVerified;
      return runAttempt(entity.api.redactForAll(event.requester));
  }
}

export const driver: Driver<TranscriptPrivacy> = {
  reset: () => { entities.clear(); },
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: (key) => Effect.runSync(entityOf(key).api.state()),
};

export const options: Options<TranscriptPrivacy> = {
  keys: ["meeting-a", "meeting-b"],
};
