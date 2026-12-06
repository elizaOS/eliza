// spec/x/auth.md, "Only one OAuth2 refresh runs at a time and account rotation advances the session epoch"; spec/x/engagement.md, "Pagination tracks seen cursors and refuses cycles while engagement barriers prevent duplicate writes"; spec/x/threads.md, "A thread reserves the quote URL budget on its first post and tracks exact remaining weighted text"
export function xControllerDriver<S, E>(factory: () => {
  step(key: string, event: E): { readonly accepted: boolean }
  getState(key: string): S
}) {
  let instance = factory()
  return {
    reset() { instance = factory() },
    observe(key: string): S { return instance.getState(key) },
    dispatch(key: string, event: E): "accepted" | "refused" {
      return instance.step(key, event).accepted ? "accepted" : "refused"
    },
  }
}
