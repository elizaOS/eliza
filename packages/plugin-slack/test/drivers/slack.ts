// spec/slack/index.md, "Story: Answer one Slack message through its proper installation and thread"
import { Effect, Ref } from "effect"
import { AgentRuntime, type Content, type IAgentRuntime, type Memory, type TargetInfo, type UUID } from "@elizaos/core"
import type { Driver, Options } from "../../gen/slack.conformance.ts"
import type { Event, SlackAdmission, SlackConversation, SlackEffect, SlackInbound, SlackInstallation, SlackMessageKey, SlackSession } from "../../gen/slack.ts"
import { createSlackInbound, type SlackInboundConfig } from "../../src/index.vibe"

interface SessionInstance {
  installation: SlackInstallation
  claims: SlackMessageKey[]
  lastOutput: SlackEffect[]
  active: Ref.Ref<boolean> | undefined
  inbound: ((input: unknown, requestBody: unknown) => Effect.Effect<void, unknown>) | undefined
  currentPolicy: SlackAdmission
  currentInbound: SlackInbound | undefined
  delivered: TargetInfo | undefined
}

const emptyInstallation: SlackInstallation = {
  accountId: "",
  teamId: "",
  enterpriseId: "E1",
  botUserId: "",
  epoch: 0,
}

const defaultPolicy: SlackAdmission = {
  allowBots: false,
  dmMode: "SlackDmDisabled",
  dmEnabled: false,
  dmAllowlisted: false,
  dmPaired: false,
  groupDmEnabled: false,
  groupDmAllowed: false,
  channelAllowed: false,
  channelUserAllowed: false,
  requireMention: true,
}

const instances = new Map<string, SessionInstance>()

function freshInstance(): SessionInstance {
  return {
    installation: { ...emptyInstallation },
    claims: [],
    lastOutput: [],
    active: undefined,
    inbound: undefined,
    currentPolicy: defaultPolicy,
    currentInbound: undefined,
    delivered: undefined,
  }
}

function getDelivered(instance: SessionInstance): TargetInfo | undefined {
  return instance.delivered
}

function getOrCreate(key: string): SessionInstance {
  const existing = instances.get(key)
  if (existing !== undefined) return existing
  const created = freshInstance()
  instances.set(key, created)
  return created
}

function channelTypeOf(conversation: SlackConversation): string | undefined {
  switch (conversation) {
    case "SlackDirect": return "im"
    case "SlackHome": return "app_home"
    case "SlackGroupDirect": return "mpim"
    case "SlackPrivate": return "group"
    case "SlackPublic": return "channel"
    case "SlackUnknownConversation": return undefined
  }
}

function buildRuntime(onHandled: (memory: Memory, callback: (reply: Content) => Promise<Memory[]>) => Promise<void>): IAgentRuntime {
  const memories = new Map<string, Memory>()
  const agentId: UUID = "00000000-0000-4000-8000-000000000001"
  const fallbackId: UUID = "00000000-0000-4000-8000-000000000099"
  const runtime = new AgentRuntime({
    agentId,
    character: { name: "SlackDriver", bio: [] },
  })
  runtime.ensureConnection = () => Promise.resolve(undefined)
  runtime.createMemory = (memory: Memory) => {
    const id = memory.id ?? fallbackId
    memories.set(id, memory)
    return Promise.resolve(id)
  }
  runtime.getMemoryById = (id: UUID) => Promise.resolve(memories.get(id) ?? null)
  runtime.messageService = {
    handleMessage: async (_rt, memory, callback) => {
      await onHandled(memory, async (reply) => (callback ? callback(reply) : []))
      return {
        outcome: { status: "completed", effects: [] },
        didRespond: true,
        responseContent: null,
        responseMessages: [],
        state: { values: {}, data: {}, text: "" },
      }
    },
    shouldRespond: () => ({ shouldRespond: true, skipEvaluation: true, reason: "driver" }),
    processAttachments: (_rt, attachments) => Promise.resolve(attachments),
    deleteMessage: () => Promise.resolve(undefined),
    clearChannel: () => Promise.resolve(undefined),
  }
  return runtime
}

function makeDynamicConfig(instance: SessionInstance, installation: SlackInstallation): SlackInboundConfig {
  return {
    accountId: installation.accountId,
    get channels(): ReadonlySet<string> {
      const inbound = instance.currentInbound
      const policy = instance.currentPolicy
      if (inbound?.conversation === "SlackGroupDirect") {
        return policy.groupDmAllowed ? new Set() : new Set(["__blocked__"])
      }
      return policy.channelAllowed && policy.channelUserAllowed ? new Set() : new Set(["__blocked__"])
    },
    get directUsers(): ReadonlySet<string> {
      const inbound = instance.currentInbound
      return instance.currentPolicy.dmAllowlisted && inbound !== undefined ? new Set([inbound.senderId]) : new Set()
    },
    get allowBots(): boolean {
      return instance.currentPolicy.allowBots
    },
    get dmMode(): SlackAdmission["dmMode"] {
      return instance.currentPolicy.dmEnabled ? instance.currentPolicy.dmMode : "SlackDmDisabled"
    },
    get groupDms(): boolean {
      return instance.currentPolicy.groupDmEnabled
    },
    get requireMention(): boolean {
      return instance.currentPolicy.requireMention
    },
  }
}

export const driver: Driver = {
  async reset() {
    for (const instance of instances.values()) {
      if (instance.active !== undefined) {
        await Effect.runPromise(Ref.set(instance.active, false))
      }
    }
    instances.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const instance = getOrCreate(key)
    instance.lastOutput = []
    if (by !== "SlackSocket") return "refused"
    if (event.type === "bindSlack") {
      if (event.installation.epoch <= instance.installation.epoch) return "refused"
      const active = await Effect.runPromise(Ref.make(true))
      const runtime = buildRuntime(async (_memory, callback) => {
        await callback({ text: "ack" })
      })
      const config = makeDynamicConfig(instance, event.installation)
      try {
        const inbound = await Effect.runPromise(createSlackInbound(runtime, config, {
          installation: event.installation,
          active,
          lookupChannel: () => Promise.resolve(undefined),
          send(target: TargetInfo) {
            instance.delivered = target
            const providerMessageIds: [string, ...string[]] = ["1.0"]
            return Effect.succeed({
              kind: "delivered" as const,
              receipt: { providerMessageIds, acceptedAt: 1, persistence: { status: "not_attempted" as const, reason: "driver" } },
              memories: [],
            })
          },
          checkPairing: () => Promise.resolve({ allowed: instance.currentPolicy.dmPaired }),
        }))
        if (instance.active !== undefined) {
          await Effect.runPromise(Ref.set(instance.active, false))
        }
        instance.active = active
        instance.inbound = inbound
        instance.installation = { ...event.installation }
        instance.claims = []
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "claimSlack") {
      if (instance.inbound === undefined) return "refused"
      const { inbound, policy } = event
      if (inbound.eventAccount !== instance.installation.accountId || inbound.eventEpoch !== instance.installation.epoch) {
        return "refused"
      }
      instance.currentPolicy = policy
      instance.currentInbound = inbound
      instance.delivered = undefined
      const channelType = channelTypeOf(inbound.conversation)
      const rawEvent: Record<string, unknown> = inbound.eventKind === "SlackReaction"
        ? { type: "reaction_added", channel: inbound.channelId, ts: inbound.messageTs }
        : {
            type: inbound.eventKind === "SlackMention" ? "app_mention" : "message",
            channel: inbound.channelId,
            ts: inbound.messageTs,
            ...(inbound.fromBot ? { bot_id: inbound.senderId } : { user: inbound.senderId }),
            text: inbound.mentionsBot ? `<@${instance.installation.botUserId}> hi` : "hi",
            ...(inbound.threadTs !== "" ? { thread_ts: inbound.threadTs } : {}),
            ...(channelType !== undefined ? { channel_type: channelType } : {}),
            ...(inbound.eventKind === "SlackSystemNotice" ? { subtype: "channel_join" } : {}),
          }
      const requestBody: Record<string, unknown> = {
        ...(inbound.eventTeam !== "" ? { team_id: inbound.eventTeam } : {}),
        ...(inbound.eventEnterprise !== "" ? { enterprise_id: inbound.eventEnterprise } : {}),
      }
      await Effect.runPromise(instance.inbound(rawEvent, requestBody))
      const delivered = getDelivered(instance)
      if (delivered === undefined) return "refused"
      instance.claims.push({ keyChannel: inbound.channelId, keyTimestamp: inbound.messageTs })
      instance.lastOutput = [{
        tag: "DeliverSlackEvent",
        inbound,
        replyTarget: {
          targetAccount: delivered.accountId ?? "",
          targetChannel: delivered.channelId ?? "",
          targetThread: delivered.threadId ?? "",
        },
      }]
      return "accepted"
    }
    return "refused"
  },
  observe(key: string): Promise<SlackSession> {
    const instance = getOrCreate(key)
    return Promise.resolve({
      installation: { ...instance.installation },
      claims: instance.claims.map((claim) => ({ ...claim })),
    })
  },
  observeOutput(key: string): Promise<readonly SlackEffect[]> {
    return Promise.resolve(getOrCreate(key).lastOutput)
  },
}

export const options: Options = { keys: ["a", "b"] }
