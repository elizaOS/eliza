// spec/agentOrchestrator/index.md, "Only the owner directs coding agents, and a message without a session id reaches only its own room's subagents"; spec/agentOrchestrator/sessionAdmission.md, "Disk budget and subscription attendance fail closed"; spec/agentOrchestrator/taskLifecycle.md, "Story: Track an orchestrated coding task from creation through verified completion"
//
// One shared reader for the identifier words the orchestrator
// binds: task, thread, session, queue, project, workspace and
// parent-workspace words, provider-route words, credential
// bridge token and hash words, subscription request and subject
// words, and repository and git-ref words. Each site used to
// trim or raw-compare these words on its own, so a padded
// session, task, workspace or provider-route word read as the
// clean word in actions, a padded bridge token verified, padded
// subscription request/subject words were cleaned into an
// authorization, and a padded repository or branch word read
// clean, while a padded lookup word was a separate namespace
// beside its clean twin in the task, session and workspace
// stores. These are granting, targeting or binding words, so
// they read exact-literal only against the shipped spellings:
// never trimmed, folded or cleaned into the word they resemble,
// and a refused word targets, binds or grants nothing.
// Descriptive text — task titles, goals, instructions, labels,
// search words, model names and message bodies — is untouched
// and keeps its own handling, as do workdir paths.
// eslint-disable-next-line no-control-regex -- Orchestrator identifier words refuse C0/C1 controls, DEL, bidi controls and invisible format characters instead of aliasing a clean word.
const refusedIdentifierCharacter = /[\u0000-\u0020\u007f-\u00a0\u00ad\u061c\u1680\u180e\u2000-\u200f\u2028\u2029\u202a-\u202e\u202f\u205f\u2060-\u2064\u2066-\u206f\u3000\ufeff\ufff9-\ufffb\uff01-\uff5e]/
const identifierWord = /^[A-Za-z0-9][A-Za-z0-9._:@=-]*$/
const digestWord = /^[a-f0-9]{64}$/
const routeWord = /^(?:cerebras-fast|anthropic-api|openai-api|deepseek-api|zai-coding|zai-api|kimi-coding|moonshot-api|xai-api)$/
const repositoryWord = /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\.git)?\/?$/
const gitRefWord = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/

export function readOrchestratorIdentifierWord(value: unknown, limit = 256): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > limit) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  return identifierWord.test(value) ? value : undefined
}

// A credential bridge token is the shipped randomHex(32)
// spelling and its hash the sha256 spelling; a padded or
// uppercase respelling refuses instead of verifying clean.
export function readOrchestratorDigestWord(value: unknown): string | undefined {
  return typeof value === "string" && digestWord.test(value) ? value : undefined
}

export function readOrchestratorRouteWord(value: unknown): string | undefined {
  return typeof value === "string" && routeWord.test(value) ? value : undefined
}

// The shipped repository spellings are the owner/repo slug and
// the hosted https URL, each optionally carrying the .git or
// trailing-slash suffix the producers already emit; padding or
// invisible characters refuse instead of cleaning to the slug.
export function readOrchestratorRepositoryWord(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  return repositoryWord.test(value) ? value : undefined
}

export function readOrchestratorGitRefWord(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return undefined
  if (refusedIdentifierCharacter.test(value)) return undefined
  return gitRefWord.test(value) ? value : undefined
}

export function orchestratorIdentifierWordsValid(
  words: ReadonlyArray<readonly [unknown, number?]>,
): boolean {
  return words.every(([word, limit]) => word === undefined || readOrchestratorIdentifierWord(word, limit) !== undefined)
}
