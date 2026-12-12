# Coding shell sessions and approvals

Models destructive shell command one-time confirmation challenges, background shell session lifecycle and output polling offsets, and leased shell output artifacts.

## Story: Gate destructive shell commands, manage background jobs, and page spilled output artifacts

> As the owner, I want destructive shell commands to require a single-use, context-bound, unexpired confirmation challenge, background sessions to stay bounded with monotone incremental polling, and spilled shell outputs to be readable through leased artifact handles.

### Destructive commands require a bound, unexpired, single-use confirmation challenge

The shell verifies that the requester is the owner before issuing a challenge. It binds the operation, command digest, canonical working directory, requester identity, room, the message that asked for the command, and expiration time. For background input the operation includes the session handle. The challenge token goes to the owner through a user-facing channel and never into model-visible results. A later owner message in the same room containing only `confirm` followed by the token allows the same operation with `confirm=true` within five minutes. The tool takes the token from the owner's reply. Supplying tool arguments alone cannot authorize the operation. Execution consumes the challenge immediately so it cannot be replayed.

```quint
type BgStatus = BgNone | BgRunning | BgExited | BgKilled
type ShellSession = {
  clock: int,
  challengeActive: bool,
  challengeDigest: str,
  challengeCwd: str,
  challengeIssuer: str,
  challengeMessage: str,
  challengeExpiresAt: int,
  destructiveRuns: int,
  bgStatus: BgStatus,
  bgStdoutTotal: int,
  bgStdoutCursor: int,
  bgActiveCount: int,
  artifactActive: bool,
  artifactBytes: int,
  artifactExpiresAt: int,
  artifactReads: int
}
pure val initial: ShellSession = {
  clock: 0,
  challengeActive: false,
  challengeDigest: "",
  challengeCwd: "",
  challengeIssuer: "",
  challengeMessage: "",
  challengeExpiresAt: 0,
  destructiveRuns: 0,
  bgStatus: BgNone,
  bgStdoutTotal: 0,
  bgStdoutCursor: 0,
  bgActiveCount: 0,
  artifactActive: false,
  artifactBytes: 0,
  artifactExpiresAt: 0,
  artifactReads: 0
}
pure def canIssueChallenge(s: ShellSession, digest: str, cwd: str, issuer: str, messageId: str): bool =
  digest != "" and cwd != "" and issuer != "" and messageId != ""
pure def issueChallenge(s: ShellSession, digest: str, cwd: str, issuer: str, messageId: str): ShellSession = {
  ...s,
  challengeActive: true,
  challengeDigest: digest,
  challengeCwd: cwd,
  challengeIssuer: issuer,
  challengeMessage: messageId,
  challengeExpiresAt: s.clock + 5
}
pure def canConsumeChallenge(s: ShellSession, digest: str, cwd: str, issuer: str, messageId: str): bool =
  s.challengeActive and s.clock < s.challengeExpiresAt and
  digest == s.challengeDigest and cwd == s.challengeCwd and issuer == s.challengeIssuer and
  messageId != "" and messageId != s.challengeMessage
pure def consumeChallenge(s: ShellSession, digest: str, cwd: str, issuer: str, messageId: str): ShellSession = {
  ...s,
  challengeActive: false,
  challengeDigest: "",
  challengeCwd: "",
  challengeIssuer: "",
  challengeMessage: "",
  challengeExpiresAt: 0,
  destructiveRuns: s.destructiveRuns + 1
}
pure def canAdvanceClock(s: ShellSession, delta: int): bool = delta > 0 and delta <= 10
pure def advanceClock(s: ShellSession, delta: int): ShellSession = {
  ...s,
  clock: s.clock + delta
}
```

### Background shell sessions enforce concurrency caps and monotone incremental output polling

This state machine models a single tracked background session slot (`bgActiveCount` in `{0, 1}`) under the per-conversation cap of 16 sessions. Starting requires the slot to be free and under the cap, each tracked output append adds 1 to 1,000 bytes while running (the shell clamps chunks to that range), polling from a valid offset advances the cursor to the total tracked output, and exiting or killing releases the active session slot.

```quint
pure def canStartBackground(s: ShellSession): bool =
  s.bgStatus != BgRunning and s.bgActiveCount < 16
pure def startBackground(s: ShellSession): ShellSession = {
  ...s,
  bgStatus: BgRunning,
  bgStdoutTotal: 0,
  bgStdoutCursor: 0,
  bgActiveCount: s.bgActiveCount + 1
}
pure def canAppendBgOutput(s: ShellSession, bytes: int): bool =
  s.bgStatus == BgRunning and bytes > 0 and bytes <= 1000
pure def appendBgOutput(s: ShellSession, bytes: int): ShellSession = {
  ...s,
  bgStdoutTotal: s.bgStdoutTotal + bytes
}
pure def canPollBackground(s: ShellSession, offset: int): bool =
  s.bgStatus != BgNone and offset >= s.bgStdoutCursor and offset <= s.bgStdoutTotal
pure def pollBackground(s: ShellSession, offset: int): ShellSession = {
  ...s,
  bgStdoutCursor: s.bgStdoutTotal
}
pure def canExitBackground(s: ShellSession): bool =
  s.bgStatus == BgRunning and s.bgActiveCount > 0
pure def exitBackground(s: ShellSession): ShellSession = {
  ...s,
  bgStatus: BgExited,
  bgActiveCount: s.bgActiveCount - 1
}
pure def canKillBackground(s: ShellSession): bool =
  s.bgStatus == BgRunning and s.bgActiveCount > 0
pure def killBackground(s: ShellSession): ShellSession = {
  ...s,
  bgStatus: BgKilled,
  bgActiveCount: s.bgActiveCount - 1
}
```

### Background stdin reaches a command interpreter only through the command policy

Text written to a background session's stdin can run as code, and no reading of the session's command can tell every program that executes its input from one that does not, so stdin is checked unless the session's command is known to take it only as data. A session takes stdin as data only when its command, as it was started and before any redaction, is one simple command with no pipe, list, redirection, substitution, glob, variable, assignment, wrapper or path, whose program is one of `cat`, `wc`, `sort`, `uniq`, `head`, `tail`, `tr`, `cut`, `nl`, `grep` (without `-f`), `base64`, `md5sum`, `sha1sum`, `sha256sum`, `sha512sum`, `gzip`, `gunzip`, `xxd`, `od` or `jq`. Every other session's stdin is checked: a write that matches the forbidden-command list is refused, and any other write runs only after the owner confirms that exact text through a one-time challenge in the session's directory. A program that is not on that list, a shell, an interpreter, a wrapper such as `sudo`, `env` or `busybox`, and a program named by a path are all checked, whatever their arguments say.

The forbidden-command list matches commands by tokens, not by prefix: quoting, escapes and line continuations are removed, every command of a `;`, `&&`, `||`, `|`, `&`, newline, subshell, group or substitution list is checked, wrappers such as `env`, `exec`, `sudo`, `nice`, `timeout` and `xargs` are unwrapped, and the scripts of `sh -c`, `eval`, `env -S` and `find -exec` are checked as commands. A rule matches when the command names the same program and carries every flag and argument the rule names. `shutdown`, `reboot`, `halt` and `poweroff` are also destructive commands.

```quint
type StdinTarget = StdinData | StdinChecked
pure def mayWriteBackgroundStdin(target: StdinTarget, forbidden: bool, ownerConfirmed: bool): bool =
  match target {
    | StdinData => true
    | StdinChecked => not(forbidden) and ownerConfirmed
  }
pure def lawCheckedStdinNeedsTheOwner(forbidden: bool): bool =
  not(mayWriteBackgroundStdin(StdinChecked, forbidden, false))
pure def lawForbiddenCheckedStdinIsRefused(ownerConfirmed: bool): bool =
  not(mayWriteBackgroundStdin(StdinChecked, true, ownerConfirmed))
pure def lawConfirmedCheckedStdinIsWritten(forbidden: bool): bool =
  not(forbidden) implies mayWriteBackgroundStdin(StdinChecked, forbidden, true)
```

### Leased output artifacts allow bounded paging until lease expiration

Spilling large foreground command output registers an immutable byte artifact with a lease expiration. The model bounds tracked artifact sizes to 1 to 10,000 bytes (the shell projects larger artifacts and offsets into that window and clamps page limits to the 20,000-character ceiling). Paging reads are allowed only in the originating runtime and conversation while the lease is unexpired, the offset lies within the artifact size, and the page limit is within the 20,000-character ceiling. Stopping the shell service releases the runtime's files. A spill failure reports that the command ran and its full output could not be saved.

```quint
pure def canCreateArtifact(s: ShellSession, artifactSize: int): bool =
  artifactSize > 0 and artifactSize <= 10000
pure def createArtifact(s: ShellSession, artifactSize: int): ShellSession = {
  ...s,
  artifactActive: true,
  artifactBytes: artifactSize,
  artifactExpiresAt: s.clock + 10
}
pure def canReadArtifactPage(s: ShellSession, offset: int, limit: int): bool =
  s.artifactActive and s.clock < s.artifactExpiresAt and
  offset >= 0 and offset <= s.artifactBytes and
  limit > 0 and limit <= 20000
pure def readArtifactPage(s: ShellSession, offset: int, limit: int): ShellSession = {
  ...s,
  artifactReads: s.artifactReads + 1
}
pure val digestValues = Set("d1", "d2", "")
pure val cwdValues = Set("/work", "/other")
pure val issuerValues = Set("owner", "guest")
pure val messageIdValues = Set("m1", "m2", "")
pure val deltaValues = Set(0, 1, 6)
pure val bytesValues = Set(10, 50)
pure val offsetValues = Set(0, 10, 50)
pure val artifactSizeValues = Set(0, 100, 500)
pure val limitValues = Set(50, 1000)
```

### SHELL runs commands and manages background jobs and history for an admin

SHELL runs a command in the conversation's working directory (`run`, the one
assumed when none is named), pages an output artifact, starts, polls, writes
to, kills and lists background jobs, and views or clears the command history.
A foreground command files its effect after a successful exit. Starting a
job and writing its input file their effects once the shell accepts them.
A kill files its effect with the terminal state reported by the shell. For
a running job, the shell requests termination and records the job as
killed only if the termination request succeeds. On POSIX the shell owns
a process group for each job. Cancellation, timeout and output overflow
stop the foreground group before reporting the result. Background kill
and service shutdown target the job group too. A process that starts
its own session can leave that group. On Windows these operations target
the direct child. For a job that already ended, the shell reports its terminal
state. Clearing the history files an effect after the clear. A foreground
command that fails or times out files nothing, and a refused request files
nothing. The shell session's steps are checked as functions, so the effects
declare that they lack machine proofs.

Background pages use offsets in the redacted stream. A cancelled foreground request cannot report success. A verification receipt identifies a direct test, build, lint or type check command. Quoted command names and shell chains that can mask an exit code do not count. A report of zero tests is distinct from passing a test suite.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type ArtifactStream = Stdout | Stderr
type ShellToolInput =
  | Run({ command: str, confirm: O::MaybeFlag, confirmation_challenge: O::MaybeText, cwd: O::MaybeText, timeout: O::MaybeInt })
  | ReadOutputArtifact({ artifact_limit: O::MaybeInt, artifact_offset: O::MaybeInt, artifact_stream: ArtifactStream, handle: str })
  | StartBackground({ command: str, confirm: O::MaybeFlag, confirmation_challenge: O::MaybeText, cwd: O::MaybeText })
  | PollBackground({ handle: str, stderr_offset: O::MaybeInt, stdout_offset: O::MaybeInt })
  | WriteBackground({ confirm: O::MaybeFlag, confirmation_challenge: O::MaybeText, handle: str, stdin: str })
  | KillBackground({ handle: str })
  | ListBackground
  | ClearHistory
  | ViewHistory({ limit: O::MaybeInt })
pure val unmodeledShellStep: str = "the shell session's steps are checked as functions, not driven as a machine that returns a proof"
pure val shellTool: Action = { name: "SHELL", contexts: Set(C::Code, C::Terminal, C::Automation), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [
  { name: "shell.run", on: "Run", resource: "shell.command", binding: Unmodeled(unmodeledShellStep), commit: Durable },
  { name: "shell.start_background", on: "StartBackground", resource: "shell.background", binding: Unmodeled(unmodeledShellStep), commit: ProviderAccepted },
  { name: "shell.write_background", on: "WriteBackground", resource: "shell.background", binding: Unmodeled(unmodeledShellStep), commit: ProviderAccepted },
  { name: "shell.kill_background", on: "KillBackground", resource: "shell.background", binding: Unmodeled(unmodeledShellStep), commit: Durable },
  { name: "shell.clear_history", on: "ClearHistory", resource: "shell.history", binding: Unmodeled(unmodeledShellStep), commit: Durable } ] }
```

### Shell session invariants and reachability

For the single tracked background session slot, `bgActiveCount` stays within `[0, 16]` and equals `1` when running and `0` otherwise; output cursors never exceed produced bytes, challenges are consumed on use and never by the message that issued them, and each workflow is reachable.

```quint
pure def alwaysShellSessionValid(s: ShellSession): bool =
  s.clock >= 0 and
  s.destructiveRuns >= 0 and
  s.bgActiveCount >= 0 and s.bgActiveCount <= 16 and
  s.bgStdoutTotal >= 0 and s.bgStdoutCursor >= 0 and s.bgStdoutCursor <= s.bgStdoutTotal and
  s.artifactBytes >= 0 and s.artifactReads >= 0 and
  (s.bgStatus == BgRunning implies s.bgActiveCount == 1) and
  (s.bgStatus != BgRunning implies s.bgActiveCount == 0)
pure def stepChallengeConsumedOnce(before: ShellSession, via: str, after: ShellSession): bool =
  via == "consumeChallenge" implies (
    before.challengeActive and not(after.challengeActive) and after.destructiveRuns == before.destructiveRuns + 1
  )
pure def lawIssuingMessageCannotConfirm(s: ShellSession, digest: str, cwd: str, issuer: str, messageId: str): bool =
  messageId == s.challengeMessage implies not(canConsumeChallenge(s, digest, cwd, issuer, messageId))
pure def stepBgCursorMonotone(before: ShellSession, via: str, after: ShellSession): bool =
  via == "pollBackground" implies after.bgStdoutCursor >= before.bgStdoutCursor
pure def sometimesDestructiveConfirmed(s: ShellSession): bool = s.destructiveRuns > 0
pure val eval_witness_sometimesDestructiveConfirmed = (("issueChallenge", "d1", "/work", "owner", "m1"), ("consumeChallenge", "d1", "/work", "owner", "m2"))
pure def sometimesBgPolledAndKilled(s: ShellSession): bool = s.bgStatus == BgKilled and s.bgStdoutCursor > 0
pure val eval_witness_sometimesBgPolledAndKilled = ("startBackground", ("appendBgOutput", 10), ("pollBackground", 0), "killBackground")
pure def sometimesArtifactPaged(s: ShellSession): bool = s.artifactReads > 0
pure val eval_witness_sometimesArtifactPaged = (("createArtifact", 100), ("readArtifactPage", 0, 50))
```
