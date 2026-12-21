// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"; spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
//
// One reader for the whole Signal server/bridge reply word family: the
// error-code words, the lowercase server code words, and the phone-number
// sharing word. Error codes are descriptive server words whose shipped
// readers already fold case (toUpperCase), so they are read trimmed and
// uppercased here too, and a blank code names nothing and takes the
// caller's fallback instead of travelling on as a code no downstream
// reader recognises. The lowercase server words that gate protective
// outcomes (a CAPTCHA challenge, a changed safety number) are read trimmed
// and case-folded, so a respelled one still protects. Phone-number sharing
// is asymmetric: the protective values fold, but "everybody" grants
// sharing, so it is read as an exact literal only and never folded.

export type SignalPhoneSharingWord = "everybody" | "contacts" | "nobody"

const protectiveSharingWords = new Map<string, SignalPhoneSharingWord>([
  ["contacts", "contacts"],
  ["nobody", "nobody"],
])

export function readSignalErrorCodeWord(
  value: string | undefined,
  fallback: string,
): string {
  if (value === undefined) return fallback
  const code = value.trim().toUpperCase()
  return code === "" ? fallback : code
}

export function isSignalServerCodeWord(
  value: string | undefined,
  word: string,
): boolean {
  return value !== undefined && value.trim().toLowerCase() === word
}

export function readSignalPhoneSharingWord(
  value: string | undefined,
  fallback: SignalPhoneSharingWord,
): SignalPhoneSharingWord {
  if (value === "everybody") return "everybody"
  if (value === undefined) return fallback
  return protectiveSharingWords.get(value.trim().toLowerCase()) ?? fallback
}
