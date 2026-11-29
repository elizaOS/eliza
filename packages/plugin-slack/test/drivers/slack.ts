// spec/slack/index.md, "A public or private mention takes the app-mention lane and replies to the captured thread"
import type { IAgentRuntime, Memory, UUID } from "@elizaos/core"
import { Effect, Redacted } from "effect"
import type { Driver, Options } from "../../gen/slack.conformance.ts"
import { initial, type Event, type SlackCaller, type SlackConversation, type SlackSession } from "../../gen/slack.ts"
import { createSlackRuntimeSession, type SlackRuntimeSession } from "../../src/service.vibe"

const AGENT_ID: UUID = "00000000-0000-0000-0000-000000000001"

const sessions = new Map<string, SlackRuntimeSession>()

function makeDriverRuntime(): IAgentRuntime {
  const memories = new Map<UUID, Memory>()
  return {
    agentId: AGENT_ID,
    ensureConnection: () => Promise.resolve(),
    createMemory: (memory: Memory) => {
      if (memory.id && !memories.has(memory.id)) {
        memories.set(memory.id, memory)
      }
      return Promise.resolve(memory.id ?? AGENT_ID)
    },
    getMemoryById: (id: UUID) => Promise.resolve(memories.get(id) ?? null),
    messageService: {
      handleMessage: () => Promise.resolve({ didRespond: false, responseContent: null, responseMessages: [] }),
    },
  } as unknown as IAgentRuntime
}

async function getSession(key: string): Promise<SlackRuntimeSession> {
  let session = sessions.get(key)
  if (!session) {
    session = await Effect.runPromise(
      createSlackRuntimeSession(makeDriverRuntime(), {
        accountId: `slack-${key}`,
        botToken: Redacted.make("xoxb-driver"),
        appToken: Redacted.make("xapp-driver"),
        channels: new Set(),
        directUsers: new Set(),
        allowBots: false,
        dmMode: "SlackDmPairing",
        groupDms: false,
        requireMention: true,
      }),
    )
    sessions.set(key, session)
  }
  return session
}

function channelTypeOf(conversation: SlackConversation): string | undefined {
  if (conversation === "SlackDirect") return "im"
  if (conversation === "SlackHome") return "app_home"
  if (conversation === "SlackGroupDirect") return "mpim"
  if (conversation === "SlackPrivate") return "group"
  if (conversation === "SlackPublic") return "channel"
  return undefined
}

export const options: Options = {
  keys: ["a", "b"],
}

export const driver: Driver = {
  async reset() {
    for (const session of sessions.values()) {
      await Effect.runPromise(session.stop())
    }
    sessions.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const caller: SlackCaller = by === "SlackSocket" ? "SlackSocket" : "SlackUntrusted"
    const session = await getSession(key)
    try {
      if (event.type === "bindSlack") {
        await Effect.runPromise(session.bind(event.installation, caller))
        return "accepted"
      }
      if (event.inbound.eventKind !== "SlackMessage" && event.inbound.eventKind !== "SlackMention") {
        return "refused"
      }
      const current = await Effect.runPromise(session.getSession())
      const botMention = current.installation.botUserId !== "" ? `<@${current.installation.botUserId}>` : ""
      const channelType = channelTypeOf(event.inbound.conversation)
      const rawEvent: Record<string, unknown> = {
        type: event.inbound.eventKind === "SlackMention" ? "app_mention" : "message",
        channel: event.inbound.channelId,
        ts: event.inbound.messageTs,
        text: event.inbound.mentionsBot ? `hi ${botMention}` : "hello",
        ...(event.inbound.threadTs !== "" ? { thread_ts: event.inbound.threadTs } : {}),
        ...(channelType !== undefined ? { channel_type: channelType } : {}),
        ...(event.inbound.fromBot ? { bot_id: event.inbound.senderId } : { user: event.inbound.senderId }),
      }
      const accepted = await Effect.runPromise(
        session.ingest(
          rawEvent,
          {
            ...(event.inbound.eventTeam !== "" ? { team_id: event.inbound.eventTeam } : {}),
            ...(event.inbound.eventEnterprise !== "" ? { enterprise_id: event.inbound.eventEnterprise } : {}),
          },
          {
            caller,
            accountId: event.inbound.eventAccount,
            epoch: event.inbound.eventEpoch,
            policyOverride: event.policy,
          },
        ),
      )
      return accepted ? "accepted" : "refused"
    } catch {
      return "refused"
    }
  },
  async observe(key: string): Promise<SlackSession> {
    const session = sessions.get(key)
    if (!session) return initial
    return Effect.runPromise(session.getSession())
  },
}
