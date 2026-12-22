// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/chats.md, "Choosing a filter, searching, refreshing or paging loads pages under ticketed reads and single-use cursors"; spec/signal/agent.md, "Only the owner's approval of the revision shown sends, and it sends exactly the proposed text to the proposed chat; an approval of anything else sends nothing"
//
// One shared reader for the identifier words Signal admission,
// route queries, agent proposals, connector routing and sign-in
// bind: account/member and chat words, recipient words, filter/
// cursor/limit words, send idempotency keys, attachment words,
// username words, phone words, group invite-link and companion
// link-URI words, and the bridge/service URL words. Each site
// used to trim, lowercase, strip punctuation from or URL-fold
// these words on its own, so a padded filter/cursor/limit/chat
// route query read as the clean word, a padded chat target or
// link URI proposed as its clean twin, an uppercase or padded
// service authority folded onto the clean host, a respelled
// wire chat id cleaned into the clean chat, and a padded phone
// or link uuid folded clean. These are granting, confirmation or
// binding words, so they read exact-literal only against the
// shipped spellings: never trimmed, folded or cleaned into the
// word they resemble, and a refused word grants/binds nothing.
// Descriptive text — chat titles, search words, message text,
// device/display names and profile text — is untouched and keeps
// its own handling, as are PINs, passphrases and bearer tokens.
// eslint-disable-next-line no-control-regex -- Signal identifier words refuse C0/C1 controls, DEL, bidi controls and invisible format characters instead of aliasing a clean word.
const refusedIdentifierCharacter = /[\u0000-\u0020\u007f-\u00a0\u00ad\u061c\u1680\u180e\u2000-\u200f\u2028\u2029\u202a-\u202e\u202f\u205f\u2060-\u2064\u2066-\u206f\u3000\ufeff\ufff9-\ufffb\uff01-\uff5e]/
const identifierWord = /^[A-Za-z0-9][A-Za-z0-9._:@=-]*$/
const uuidWord = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const chatWord = /^(?:aci:[A-Za-z0-9_-]{1,64}|group:[A-Za-z0-9_-]{1,64}|note:self|\+[1-9][0-9]{6,14})$/
const recipientWord = /^(?:[A-Za-z0-9_-]{1,64}|aci:[A-Za-z0-9_-]{1,64}|group:[A-Za-z0-9_-]{1,64}|note:self|\+[1-9][0-9]{6,14})$/
const phoneWord = /^\+[1-9][0-9]{6,14}$/
const filterWord = /^(?:all|unread|direct|groups|requests|archived|note-to-self)$/
const cursorWord = /^p:[0-9]{1,7}$/
const countWord = /^[0-9]{1,7}$/
const keyWord = /^[A-Za-z0-9][A-Za-z0-9._:@=-]{0,127}$/
const attachmentWord = /^[A-Za-z0-9._:@=-]{1,128}$/
const usernameWord = /^[A-Za-z0-9_][A-Za-z0-9_.]{0,62}[A-Za-z0-9_]$|^[A-Za-z0-9_]$/
const inviteLinkWord = /^https:\/\/signal\.group\/#[A-Za-z0-9._~%+=/-]{4,480}$/

export function readSignalIdentifierWord(value: unknown, limit = 128): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > limit) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  return identifierWord.test(value) ? value : undefined
}

export function readSignalChatWord(value: unknown): string | undefined {
  return typeof value === "string" && chatWord.test(value) ? value : undefined
}

// A member word is a chat word or the bare lowercase uuid spelling
// the wire ships; an uppercase or padded respelling refuses
// instead of lowercasing/trimming into the clean member.
export function readSignalMemberWord(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  return chatWord.test(value) || uuidWord.test(value) ? value : undefined
}

export function readSignalRecipientWord(value: unknown): string | undefined {
  return typeof value === "string" && recipientWord.test(value) ? value : undefined
}

export function readSignalPhoneWord(value: unknown): string | undefined {
  return typeof value === "string" && phoneWord.test(value) ? value : undefined
}

export function readSignalFilterWord(value: unknown): string | undefined {
  return typeof value === "string" && filterWord.test(value) ? value : undefined
}

export function readSignalCursorWord(value: unknown): string | undefined {
  return typeof value === "string" && cursorWord.test(value) ? value : undefined
}

export function readSignalCountWord(value: unknown): string | undefined {
  return typeof value === "string" && countWord.test(value) ? value : undefined
}

export function readSignalKeyWord(value: unknown): string | undefined {
  return typeof value === "string" && keyWord.test(value) ? value : undefined
}

export function readSignalAttachmentWord(value: unknown): string | undefined {
  return typeof value === "string" && attachmentWord.test(value) && !value.includes("..") ? value : undefined
}

export function readSignalUsernameWord(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 64 && usernameWord.test(value) ? value : undefined
}

export function readSignalInviteLinkWord(value: unknown): string | undefined {
  return typeof value === "string" && inviteLinkWord.test(value) ? value : undefined
}

// The companion link URI is a granting word: exact-literal, no
// trim, and its uuid/pub_key words refuse padded or respelled
// spellings instead of trimming into the clean pair.
export function readSignalLinkUriWord(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > 1024) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  if (!value.startsWith("sgnl://linkdevice?")) return undefined
  const parsed = URL.parse(value)
  if (parsed === null || parsed.protocol !== "sgnl:" || parsed.hostname !== "linkdevice") return undefined
  const uuid = parsed.searchParams.get("uuid") ?? ""
  const pubKey = parsed.searchParams.get("pub_key") ?? ""
  if (readSignalIdentifierWord(uuid) === undefined || readSignalIdentifierWord(pubKey, 256) === undefined) return undefined
  return value
}

// The bridge/service URL word reads exact-literal: no trim, no
// tab/newline folding by the URL parser, and the authority itself
// must be the shipped lowercase host spelling (refusing
// invisible, fullwidth or uppercase respellings and any
// credentialed authority). Loopback http stays admissible.
export function readSignalServiceUrlWord(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > 512) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  const authority = /^https?:\/\/([^/?#]+)/.exec(value)?.[1]
  if (authority === undefined) return undefined
  if (!/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[::1\])(?::[0-9]{1,5})?$/.test(authority)) return undefined
  const parsed = URL.parse(value)
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username !== "" || parsed.password !== "") return undefined
  const host = authority.replace(/:[0-9]+$/, "")
  return parsed.hostname === host || (host === "[::1]" && parsed.hostname === "[::1]") ? value : undefined
}

export function signalIdentifierWordsValid(
  words: ReadonlyArray<readonly [unknown, number?]>,
): boolean {
  return words.every(([word, limit]) => word === undefined || readSignalIdentifierWord(word, limit) !== undefined)
}
