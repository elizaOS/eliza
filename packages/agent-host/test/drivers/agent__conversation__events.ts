// spec/agent/conversation/events.md, "Story: Hear about my conversations while my screen is open"; spec/agent/conversation/events.md, "Story: Stop hearing when I leave"; spec/agent/conversation/events.md, "Story: Learn when something keeps going wrong"
import { AgentEventService } from "@elizaos/core";
import type { Driver, Options } from "../../gen/agent__conversation__events.conformance.ts";
import type { Event, EventFeed, Frame, StreamName } from "../../gen/agent__conversation__events.ts";
import type { LiveFeed } from "../../src/access/event-feeds.vibe";
import { createEventHub, type PublishEventService } from "../../src/conversation/events.vibe";

const streamWire: Record<StreamName, string> = {
  ConversationStream: "conversation",
  NotificationStream: "notification",
  ViewInteractStream: "view-interact",
  VoiceTranscriptStream: "voice-transcript",
  ModuleStream: "module",
};

interface Held {
  readonly events: ReturnType<typeof createEventHub>;
  readonly publisher: PublishEventService;
  readonly feeds: Map<number, LiveFeed>;
  out: readonly Frame[];
}

const held = new Map<string, Held>();

function heldFor(key: string): Held {
  const found = held.get(key);
  if (found !== undefined) return found;
  const events = createEventHub();
  events.attach(new AgentEventService(), "run-1");
  const publisher = new events.PublishEventService() as PublishEventService;
  const made: Held = { events, publisher, feeds: new Map(), out: [] };
  held.set(key, made);
  return made;
}

const sink = { deliver: () => undefined, end: () => undefined };

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entry = heldFor(key);
  entry.out = [];
  entry.events.takeStep();
  switch (event.type) {
    case "subscribe": {
      const live = entry.events.hub.subscribe({
        streams: event.streams.map((stream) => streamWire[stream]),
        clientId: event.clientId === "" ? undefined : event.clientId,
      }, sink);
      const step = entry.events.takeStep();
      if (live.kind !== "live" || step === undefined) return "refused";
      const opened = step.out.find((frame) => frame.tag === "Subscribed");
      if (opened !== undefined) entry.feeds.set(opened.feed, live);
      entry.out = step.out;
      return "accepted";
    }
    case "publish": {
      if (event.source === "PluginSource") {
        if (event.news.tag !== "Transcript") return "refused";
        entry.publisher.publish("voice-transcript", {});
      } else {
        switch (event.news.tag) {
          case "Transcript": entry.events.transcript({}); break;
          case "ConversationUpdated": entry.events.conversationUpdated({}); break;
          case "ProactiveMessage": entry.events.proactiveMessage({}); break;
          case "InboxChanged": entry.events.inboxChanged({ id: "n1", runId: "run-1", seq: 1 }); break;
          case "ViewInteraction": entry.events.publishFromModule("view-interact", {}, event.news.clientId); break;
          case "ModuleEvent": entry.events.publishFromModule("custom:module", {}); break;
        }
      }
      const step = entry.events.takeStep();
      if (step === undefined) return "refused";
      entry.out = step.out;
      return "accepted";
    }
    case "closeFeed": {
      const feed = entry.feeds.get(event.feed);
      if (feed === undefined) return "refused";
      feed.close();
      const step = entry.events.takeStep();
      if (step === undefined) return "refused";
      entry.feeds.delete(event.feed);
      entry.out = step.out;
      return "accepted";
    }
    case "backlog": {
      const feed = entry.feeds.get(event.feed);
      if (feed === undefined) return "refused";
      const kept = feed.backlog(event.queuedBytes, event.frameBytes);
      const step = entry.events.takeStep();
      if (step === undefined) return "refused";
      if (!kept) entry.feeds.delete(event.feed);
      entry.out = step.out;
      return "accepted";
    }
    case "stop": {
      await entry.events.stop();
      const step = entry.events.takeStep();
      if (step === undefined) return "refused";
      entry.feeds.clear();
      entry.out = step.out;
      return "accepted";
    }
    case "reportError": {
      await entry.events.report(event.code, event.cause, event.quiet, () => Promise.resolve());
      const step = entry.events.takeStep();
      if (step === undefined) return "refused";
      entry.out = step.out;
      return "accepted";
    }
    case "expireStrike": {
      const accepted = entry.events.expireStrike(event.code);
      const step = entry.events.takeStep();
      if (!accepted || step === undefined) return "refused";
      entry.out = step.out;
      return "accepted";
    }
  }
}

export const driver: Driver<EventFeed> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entry of held.values()) await entry.events.stop();
    held.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe: (key) => heldFor(key).events.state(),
  observeOutput: (key) => heldFor(key).out,
  async [Symbol.asyncDispose]() {
    for (const entry of held.values()) await entry.events.stop();
    held.clear();
  },
};

export const options: Options<EventFeed> = { keys: ["a", "b"] };
