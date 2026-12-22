// spec/workflow/admission.md, "One owner, workflow, submission, version and input survive a retry"; spec/workflow/lifecycle.md, "A retained mutation has the same receipt after later definition changes"; spec/workflow/approvals.md, "Device steps require the exact reviewed scope and enrolled device"
//
// One shared reader for the identifier words workflow admission,
// dispatch, agent actions, routes and hosted digests bind:
// workflow and run words, version words, mutation and submission
// words, dispatch idempotency keys, node and signal words,
// source/client words, native owner/agent/installation/
// enrollment words, revision/digest words and route limit words.
// Each site used to trim or length-bound these words on its own,
// so a padded workflow, version, execution or source word read
// as the clean word in agent actions, a padded dispatch id ran
// the clean workflow and a padded idempotency key deduped onto
// the clean submission, a padded submission word was a distinct
// dedup identity, and a padded route limit folded to its count.
// These are granting, confirmation or binding words, so they
// read exact-literal only against the shipped spellings: never
// trimmed, folded or cleaned into the word they resemble, and a
// refused word grants/binds nothing. Descriptive text — workflow
// names, descriptions, search words, instructions, labels and
// snapshot text — is untouched and keeps its own handling, as
// are reviewed source bytes and payloads.
// eslint-disable-next-line no-control-regex -- Workflow identifier words refuse C0/C1 controls, DEL, bidi controls and invisible format characters instead of aliasing a clean word.
const refusedIdentifierCharacter = /[\u0000-\u0020\u007f-\u00a0\u00ad\u061c\u1680\u180e\u2000-\u200f\u2028\u2029\u202a-\u202e\u202f\u205f\u2060-\u2064\u2066-\u206f\u3000\ufeff\ufff9-\ufffb\uff01-\uff5e]/
const identifierWord = /^[A-Za-z0-9][A-Za-z0-9._:@=-]*$/
const versionWord = /^v[1-9][0-9]{0,14}$/
const uuidV4Word = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digestWord = /^[a-f0-9]{64}$/
const signalWord = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
const countWord = /^[1-9][0-9]{0,2}$/

export function readWorkflowIdentifierWord(value: unknown, limit = 256): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > limit) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  return identifierWord.test(value) ? value : undefined
}

export function readWorkflowVersionWord(value: unknown): string | undefined {
  return typeof value === "string" && versionWord.test(value) ? value : undefined
}

// A mutation word is the shipped uuid-v4 spelling or the
// sha256 spelling hosted-digest saves bind; a padded or
// uppercase respelling refuses instead of folding clean.
export function readWorkflowMutationWord(value: unknown): string | undefined {
  return typeof value === "string" && (uuidV4Word.test(value) || digestWord.test(value)) ? value : undefined
}

export function readWorkflowUuidWord(value: unknown): string | undefined {
  return typeof value === "string" && uuidV4Word.test(value) ? value : undefined
}

export function readWorkflowDigestWord(value: unknown): string | undefined {
  return typeof value === "string" && digestWord.test(value) ? value : undefined
}

export function readWorkflowSignalWord(value: unknown): string | undefined {
  return typeof value === "string" && signalWord.test(value) ? value : undefined
}

export function readWorkflowCountWord(value: unknown): string | undefined {
  return typeof value === "string" && countWord.test(value) ? value : undefined
}

export function workflowIdentifierWordsValid(
  words: ReadonlyArray<readonly [unknown, number?]>,
): boolean {
  return words.every(([word, limit]) => word === undefined || readWorkflowIdentifierWord(word, limit) !== undefined)
}
