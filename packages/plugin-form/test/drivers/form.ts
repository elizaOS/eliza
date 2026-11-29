// spec/form/index.md, "Story: Complete a form across several turns"
import type { Component, IAgentRuntime, UUID } from "@elizaos/core"
import type { Driver, Options } from "../../gen/form.conformance.ts"
import { initial, type Event, type FormSession as FormMachineState } from "../../gen/form.ts"
import { C, Form, FormService } from "../../src/index.vibe"

const AGENT_ID: UUID = "00000000-0000-0000-0000-000000000001"
const WORLD_ID: UUID = "00000000-0000-0000-0000-000000000099"

interface KeySlot {
  service: FormService
  ownerId: string | null
  registeredFields: Set<string>
}

const slots = new Map<string, KeySlot>()

function makeDriverRuntime(): IAgentRuntime {
  const components = new Map<UUID, Component>()
  return {
    agentId: AGENT_ID,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    getRoom: (roomId: UUID) => Promise.resolve({ id: roomId, worldId: WORLD_ID }),
    getService: () => null,
    getComponent: (entityId: UUID, type: string) => {
      for (const component of components.values()) {
        if (component.entityId === entityId && component.type === type) return Promise.resolve(component)
      }
      return Promise.resolve(null)
    },
    getComponents: (entityId: UUID) => Promise.resolve([...components.values()].filter((c) => c.entityId === entityId)),
    createComponent: (component: Component) => {
      components.set(component.id, structuredClone(component))
      return Promise.resolve(true)
    },
    updateComponent: (component: Component) => {
      components.set(component.id, structuredClone(component))
      return Promise.resolve()
    },
    deleteComponent: (id: UUID) => {
      components.delete(id)
      return Promise.resolve()
    },
    queryEntities: () => Promise.resolve([]),
    getTaskWorker: () => undefined,
    emitEvent: () => Promise.resolve(),
  } as unknown as IAgentRuntime
}

async function getSlot(key: string): Promise<KeySlot> {
  let slot = slots.get(key)
  if (!slot) {
    const service = await FormService.start(makeDriverRuntime())
    slot = { service, ownerId: null, registeredFields: new Set() }
    slots.set(key, slot)
  }
  return slot
}

function ensureFormControls(slot: KeySlot, formId: string, fieldKeys: readonly string[]): void {
  let changed = !slot.service.getForm(formId)
  for (const fieldKey of fieldKeys) {
    if (!slot.registeredFields.has(fieldKey)) {
      slot.registeredFields.add(fieldKey)
      changed = true
    }
  }
  if (!changed) return
  const builder = Form.create(formId).name(formId)
  for (const fieldKey of slot.registeredFields) {
    builder.control(C.text(fieldKey).optional())
  }
  slot.service.registerForm(builder.build())
}

export const driver: Driver = {
  reset() {
    slots.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const slot = await getSlot(key)
    const roomId: UUID = `00000000-0000-0000-0000-0000000000${key === "a" ? "11" : "22"}`
    try {
      if (event.type === "startForm") {
        if (slot.ownerId !== null) return "refused"
        ensureFormControls(slot, event.formId, [...event.visible, ...event.required])
        await slot.service.startSession(event.formId, event.ownerId, roomId, {
          sessionId: key,
          expiresAt: event.deadline,
          visibleFields: event.visible,
          requiredFields: event.required,
          now: 0,
        })
        slot.ownerId = event.ownerId
        return "accepted"
      }
      if (event.type === "expireForm") {
        if (slot.ownerId === null) return "refused"
        await slot.service.expireSession(key, slot.ownerId, event.at)
        return "accepted"
      }
      if (event.type === "recordAnswer") {
        const current = await slot.service.getSessionState(key, event.ownerId)
        if (current.formId !== "") {
          ensureFormControls(slot, current.formId, [...event.visible, ...event.required, event.question])
        }
        await slot.service.updateField(
          key,
          event.ownerId,
          event.question,
          event.answerText,
          event.confirmed ? 0.95 : 0.4,
          "extraction",
          undefined,
          {
            at: event.at,
            expectedRevision: event.version,
            visibleFields: event.visible,
            requiredFields: event.required,
          },
        )
        return "accepted"
      }
      if (event.type === "confirmAnswer") {
        await slot.service.confirmField(key, event.ownerId, event.question, true, {
          at: event.at,
          expectedRevision: event.version,
        })
        return "accepted"
      }
      if (event.type === "submitForm") {
        await slot.service.submit(key, event.ownerId, {
          at: event.at,
          expectedRevision: event.version,
          requireOptionalConfirmation: false,
        })
        return "accepted"
      }
      if (event.type === "stashForm") {
        await slot.service.stash(key, event.ownerId, {
          at: event.at,
          expectedRevision: event.version,
        })
        return "accepted"
      }
      if (event.type === "resumeForm") {
        await slot.service.restore(key, event.ownerId, undefined, {
          at: event.at,
          expectedRevision: event.version,
        })
        return "accepted"
      }
      await slot.service.cancel(key, event.ownerId, true, {
        at: event.at,
        expectedRevision: event.version,
      })
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key: string): Promise<FormMachineState> {
    const slot = slots.get(key)
    if (!slot || slot.ownerId === null) return initial
    return slot.service.getSessionState(key, slot.ownerId)
  },
}

export const options: Options = { keys: ["a", "b"] }
