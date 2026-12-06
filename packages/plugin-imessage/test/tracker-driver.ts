// spec/imessage/index.md, "Story: Resume native Messages polling after a recoverable row failure"; spec/imessage/context.md, "Story: Keep iMessage provider context windows bounded and deduplicated"; spec/imessage/delivery.md, "Story: Stage outbound attachments before sending and preserve partial-delivery receipts"
export function trackerDriver<S, E>(tracker: {
  reset(): void
  dispatch(key: string, event: E): { readonly accepted: boolean }
  getState(key: string): S
}) {
  return {
    reset: () => { tracker.reset() },
    dispatch: (key: string, event: E): "accepted" | "refused" => (tracker.dispatch(key, event).accepted ? "accepted" : "refused"),
    observe: (key: string): S => tracker.getState(key),
  }
}
