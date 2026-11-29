// spec/nativeSystem/index.md, "Story: Follow the device's authority for system controls"
export interface DomPullStart {
  readonly home: boolean
  readonly editable: boolean
  readonly keyboard: boolean
  readonly scrolled: boolean
}

export interface DomOverflowSelectors {
  readonly home: string
  readonly screen?: string
  readonly canvasWidth?: number
}

/** @throws {never} */
export function randomUuid(): string {
  return crypto.randomUUID()
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** @throws {never} */
export function defaultLocalStorage(): Pick<Storage, "getItem" | "setItem"> {
  return globalThis.localStorage
}

/** @throws {never} */
export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden
}

/** @throws {never} */
export function hasDocumentSelector(selector: string): boolean {
  return typeof document !== "undefined" && document.querySelector(selector) !== null
}

/** @throws {never} */
export function subscribeDocumentEvent(event: string, listener: () => void): () => void {
  if (typeof document === "undefined") return () => undefined
  document.addEventListener(event, listener)
  return () => {
    document.removeEventListener(event, listener)
  }
}

/** @throws {never} */
export function subscribeWindowEvents(events: readonly string[], listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined
  for (const event of events) window.addEventListener(event, listener)
  return () => {
    for (const event of events) window.removeEventListener(event, listener)
  }
}

/** @throws {never} */
export function readDomPullStart(
  target: EventTarget | null,
  homeSelector: string,
  editableSelector: string,
): DomPullStart | null {
  const element = typeof Element !== "undefined" && target instanceof Element ? target : null
  if (element === null) return null
  const home = element.closest(homeSelector)
  const active = element.ownerDocument.activeElement
  let scrolled = false
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (node.scrollTop > 0) {
      const overflow = typeof getComputedStyle === "function" ? getComputedStyle(node).overflowY : ""
      if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) {
        scrolled = true
        break
      }
    }
    if (node === home) break
  }
  return {
    home: home !== null,
    editable: element.closest(editableSelector) !== null,
    keyboard: active !== null && active !== element.ownerDocument.body && active.matches(editableSelector),
    scrolled,
  }
}

/** @throws {never} */
export function attachOverflowTouchListeners(params: {
  readonly eligible: () => boolean
  readonly selectors: DomOverflowSelectors
  readonly statusBand: number
  readonly editableSelector: string
  readonly homeFits: (home: { readonly scrollHeight: number; readonly clientHeight: number }) => boolean
  readonly decide: (eligible: boolean, dx: number, dy: number) => "claim" | "release" | "wait"
  readonly root?: Document
}): () => void {
  const root = params.root ?? (typeof document !== "undefined" ? document : undefined)
  if (root === undefined) return () => undefined
  const width = params.selectors.canvasWidth ?? 412
  let start: { readonly x: number; readonly y: number; readonly scale: number } | null = null
  let claimed = false

  const touchstart = (event: TouchEvent) => {
    start = null
    claimed = false
    if (event.touches.length !== 1) return
    const target = typeof Element !== "undefined" && event.target instanceof Element ? event.target : null
    const home = target?.closest<HTMLElement>(params.selectors.home) ?? null
    if (home === null || params.homeFits(home) || home.scrollTop > 0 || !params.eligible()) return
    const screen = params.selectors.screen !== undefined ? home.closest(params.selectors.screen)?.getBoundingClientRect() : undefined
    const scale = screen !== undefined && screen.width > 0 ? screen.width / width : 1
    const touch = event.touches[0]
    if (touch === undefined) return
    if ((touch.clientY - (screen?.top ?? 0)) / scale < params.statusBand) return
    const pull = readDomPullStart(target, params.selectors.home, params.editableSelector)
    if (pull === null || !pull.home || pull.editable || pull.keyboard || pull.scrolled) return
    start = { x: touch.clientX, y: touch.clientY, scale }
  }

  const touchmove = (event: TouchEvent) => {
    if (start === null) return
    if (claimed) {
      if (event.cancelable) event.preventDefault()
      return
    }
    const touch = event.touches[0]
    if (touch === undefined || event.touches.length !== 1) {
      start = null
      return
    }
    const decision = params.decide(true, (touch.clientX - start.x) / start.scale, (touch.clientY - start.y) / start.scale)
    if (decision === "wait") return
    if (decision === "release" || !event.cancelable) {
      start = null
      return
    }
    claimed = true
    event.preventDefault()
  }

  const end = () => {
    start = null
    claimed = false
  }

  const options: AddEventListenerOptions = { capture: true, passive: false }
  root.addEventListener("touchstart", touchstart, options)
  root.addEventListener("touchmove", touchmove, options)
  root.addEventListener("touchend", end, true)
  root.addEventListener("touchcancel", end, true)
  return () => {
    root.removeEventListener("touchstart", touchstart, options)
    root.removeEventListener("touchmove", touchmove, options)
    root.removeEventListener("touchend", end, true)
    root.removeEventListener("touchcancel", end, true)
  }
}
