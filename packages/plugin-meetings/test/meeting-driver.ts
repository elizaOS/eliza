// spec/meetings/disclosure.md, "Story: Enforce fail-closed transcript disclosure on session reads"; spec/meetings/import.md, "Story: Enforce byte limits, atomic validation before media persistence, and bounded transcript windows"; spec/meetings/sessions.md, "Story: Enforce single-bot attendance, capture policy, and monotonic session lifecycle"; spec/meetings/streams.md, "Story: Buffer per-speaker audio with LocalAgreement confirmation, hard-cap flushes, and generation isolation"
export function meetingMachineDriver<S, E>(create: () => {
  stepMachine(key: string, event: E): { readonly accepted: boolean }
  getState(key: string): S
}) {
  let active = create()
  return {
    reset: () => { active = create() },
    dispatch: (key: string, event: E): "accepted" | "refused" => (active.stepMachine(key, event).accepted ? "accepted" : "refused"),
    observe: (key: string): S => active.getState(key),
  }
}
