# Coding file sessions

Tracks per-conversation optimistic concurrency for a workspace file: initial and continued reads, opaque read references, overwrite protection, secret detection refusal, and surgical edits.

## Story: Protect workspace files against stale edits, accidental overwrites, and secret leaks

> As the owner, I want file edits and overwrites to succeed only after a fresh read of the current file revision, refuse content containing detected secrets, and invalidate prior read references whenever the file changes.

### Reading a file records its current revision and binds a resumable reference

A file session tracks the current file revision, whether the conversation has read the file, the last read revision, whether the file exists, and whether an opaque read reference is bound to a revision. A file counts as read only when some of its content reached the model. A batch read shares one output limit across its files: each file's header names the range actually shown, a file cut short says the line or byte where it stopped with a reference to resume from there, and a file whose content did not fit at all is listed as not shown and is not recorded as read.

Byte ranges count the original UTF-8 bytes, including any byte-order mark. Reads mask recognized credentials before selecting a page, preserving byte offsets and line breaks. A page ends on a character boundary. A starting offset inside a character or a limit too small for the first character is refused. Later reads and polls in the same turn can observe changed content.

```quint
type FileSession = {
  currentRev: int,
  lastReadRev: int,
  hasRead: bool,
  fileExists: bool,
  refBound: bool,
  refRev: int,
  editsApplied: int,
  writesApplied: int
}
pure val initial: FileSession = {
  currentRev: 1,
  lastReadRev: 0,
  hasRead: false,
  fileExists: true,
  refBound: false,
  refRev: 0,
  editsApplied: 0,
  writesApplied: 0
}
pure def canReadFile(s: FileSession): bool = s.fileExists
pure def readFile(s: FileSession): FileSession = {
  ...s,
  hasRead: true,
  lastReadRev: s.currentRev,
  refBound: true,
  refRev: s.currentRev
}
pure def canContinueRead(s: FileSession, expectedRev: int): bool =
  s.fileExists and s.refBound and expectedRev == s.refRev and expectedRev == s.currentRev
pure def continueRead(s: FileSession, expectedRev: int): FileSession = s
```

### Editing or overwriting requires a fresh read, unambiguous match, and clean content

Surgical edits require an existing file read at the current revision, no detected secrets, and either a single exact match or `replace_all` with at least one match. An explicitly empty `new_string` deletes the matched text. Omitting it or supplying a non-string never deletes anything. The rest of the file keeps its original bytes. Overwriting an existing file requires `overwrite = true`, a fresh read, and no detected secrets. The tool checks the revision again before replacing the file. A new file is created exclusively and contains no detected secrets. Every write or edit advances the file revision, updates the conversation's read revision, and invalidates previous read references.

```quint
pure def canEditFile(s: FileSession, hasSecret: bool, matchCount: int, replaceAll: bool): bool =
  s.fileExists and s.hasRead and s.lastReadRev == s.currentRev and not(hasSecret) and
  (matchCount == 1 or (replaceAll and matchCount > 0))
pure def editFile(s: FileSession, hasSecret: bool, matchCount: int, replaceAll: bool): FileSession = {
  val nextRev = s.currentRev + 1
  {
    ...s,
    currentRev: nextRev,
    lastReadRev: nextRev,
    refBound: false,
    refRev: 0,
    editsApplied: s.editsApplied + 1
  }
}
pure def canWriteExistingFile(s: FileSession, overwrite: bool, hasSecret: bool): bool =
  s.fileExists and overwrite and s.hasRead and s.lastReadRev == s.currentRev and not(hasSecret)
pure def writeExistingFile(s: FileSession, overwrite: bool, hasSecret: bool): FileSession = {
  val nextRev = s.currentRev + 1
  {
    ...s,
    currentRev: nextRev,
    lastReadRev: nextRev,
    refBound: false,
    refRev: 0,
    writesApplied: s.writesApplied + 1
  }
}
pure def canCreateNewFile(s: FileSession, hasSecret: bool): bool =
  not(s.fileExists) and not(hasSecret)
pure def createNewFile(s: FileSession, hasSecret: bool): FileSession = {
  val nextRev = s.currentRev + 1
  {
    ...s,
    fileExists: true,
    hasRead: true,
    currentRev: nextRev,
    lastReadRev: nextRev,
    refBound: false,
    refRev: 0,
    writesApplied: s.writesApplied + 1
  }
}
```

### External modifications invalidate freshness until the file is read again

An external modification advances the file's revision without updating the conversation's `lastReadRev`, forcing a fresh read before any edit or overwrite. Removing the file externally clears its existence and read reference.

```quint
pure def canExternalModify(s: FileSession): bool = s.fileExists
pure def externalModify(s: FileSession): FileSession = {
  ...s,
  currentRev: s.currentRev + 1
}
pure def canDeleteExternally(s: FileSession): bool = s.fileExists
pure def deleteExternally(s: FileSession): FileSession = {
  ...s,
  fileExists: false,
  refBound: false,
  refRev: 0
}
pure val matchCountValues = Set(0, 1, 2)
pure val expectedRevValues = Set(0, 1, 2, 3)
```

### A device file follows the same read-before-overwrite rule, by content

A file on the paired device's filesystem has no inode or modification time, so
its revision is the hash of its content. Creating a device file needs no prior
read; overwriting one needs `overwrite = true` and a read in this conversation
whose revision is still the file's current content. A write is done only once
reading the file back returns the written content, and it returns an effect
receipt. A read returns at most one output window of the file, says where it
stopped and the offset to continue from, and never cuts base64 content mid
quantum. A device bridge failure is a typed failure, never an empty result.

```quint
pure def deviceWriteAllowed(fileThere: bool, overwrite: bool, readMatchesCurrent: bool, hasSecret: bool): bool =
  not(hasSecret) and (not(fileThere) or (overwrite and readMatchesCurrent))
pure def lawDeviceOverwriteNeedsFreshRead(overwrite: bool, hasSecret: bool): bool =
  not(deviceWriteAllowed(true, overwrite, false, hasSecret))
pure def lawDeviceOverwriteNeedsFlag(readMatchesCurrent: bool, hasSecret: bool): bool =
  not(deviceWriteAllowed(true, false, readMatchesCurrent, hasSecret))
```

### File session invariants and reachability

Revisions stay positive and monotone, the last read revision never exceeds the current revision, bound read references always correspond to an existing read file, and every mutation advances the revision and clears stale references.

```quint
pure def alwaysFileSessionValid(s: FileSession): bool =
  s.currentRev >= 1 and
  s.lastReadRev >= 0 and s.lastReadRev <= s.currentRev and
  s.editsApplied >= 0 and s.writesApplied >= 0 and
  (s.refBound implies (s.fileExists and s.hasRead and s.refRev >= 1 and s.refRev <= s.currentRev))
pure def stepRevisionMonotone(before: FileSession, after: FileSession): bool =
  after.currentRev >= before.currentRev
pure def stepMutationRequiresFreshRead(before: FileSession, via: str, after: FileSession): bool =
  (via == "editFile" or via == "writeExistingFile") implies (
    before.hasRead and before.lastReadRev == before.currentRev and
    after.currentRev == before.currentRev + 1 and not(after.refBound)
  )
pure def sometimesEdited(s: FileSession): bool = s.editsApplied > 0
pure val eval_witness_sometimesEdited = ("readFile", ("editFile", false, 1, false))
pure def sometimesWrittenAndExists(s: FileSession): bool = s.writesApplied > 0 and s.fileExists
pure val eval_witness_sometimesWrittenAndExists = ("readFile", ("writeExistingFile", true, false))
pure def sometimesStaleAfterExternalChange(s: FileSession): bool = s.hasRead and s.lastReadRev < s.currentRev
pure val eval_witness_sometimesStaleAfterExternalChange = ("readFile", "externalModify")
```

### READ, WRITE, EDIT and FILE work on workspace files for an admin

READ reads one file, a batch of `paths`, or a reference from an earlier read;
WRITE creates a file or replaces one that was read with `overwrite`; EDIT
replaces exact text, one hunk or several in `edits`, in a file that was read;
FILE reads, writes, edits, searches (`grep`), matches (`glob`, with optional
`ignore` patterns) or lists (`ls`, with optional `ignore` patterns) in the
workspace, or on the paired device where its `target` is `device`, which
reads, writes and lists. A cut grep result keeps an immutable, redacted snapshot
of the admitted results. `read_search_output` pages it by reference in the same
runtime and conversation until its lease expires. Each page returns the UTF-16 offset for
the next page. A write or an edit files its effect once the file holds the new
content. A device write is complete once the device accepted it and reading it
back returns it, so FILE's write claims no more than that. The file session's
steps are checked as functions, not driven as a machine that returns a proof,
so each effect says so.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type ReadUnit = Line | Byte
type MaybeUnit = NoUnit | SomeUnit({ given: ReadUnit })
type Hunk = { new_string: str, old_string: str, replace_all: O::MaybeFlag }
type MaybeHunks = NoHunks | SomeHunks({ given: List[Hunk] })
type FileTarget = Workspace | Device
type MaybeTarget = NoTarget | SomeTarget({ given: FileTarget })
type FileEncoding = Utf8 | Base64
type MaybeEncoding = NoEncoding | SomeEncoding({ given: FileEncoding })
type GrepMode = Content | Count | FilesWithMatches
type MaybeGrepMode = NoGrepMode | SomeGrepMode({ given: GrepMode })
type ReadToolInput = ReadPaths({ expectedRevision: O::MaybeText, file_path: O::MaybeText, limit: O::MaybeInt, line_numbers: O::MaybeFlag,
  offset: O::MaybeInt, paths: O::MaybeTexts, reference: O::MaybeText, unit: MaybeUnit })
type WriteToolInput = WriteContent({ content: str, file_path: str, overwrite: O::MaybeFlag })
type EditToolInput = ReplaceText({ allow_literal_escapes: O::MaybeFlag, edits: MaybeHunks, file_path: str, new_string: O::MaybeText,
  old_string: O::MaybeText, replace_all: O::MaybeFlag })
type FileToolInput =
  | Read({ encoding: MaybeEncoding, expectedRevision: O::MaybeText, file_path: O::MaybeText, limit: O::MaybeInt, line_numbers: O::MaybeFlag,
      offset: O::MaybeInt, paths: O::MaybeTexts, reference: O::MaybeText, target: MaybeTarget, unit: MaybeUnit })
  | Write({ content: str, encoding: MaybeEncoding, file_path: str, overwrite: O::MaybeFlag, target: MaybeTarget })
  | Edit({ allow_literal_escapes: O::MaybeFlag, edits: MaybeHunks, file_path: str, new_string: O::MaybeText, old_string: O::MaybeText,
      replace_all: O::MaybeFlag, target: MaybeTarget })
  | Grep({ after: O::MaybeInt, around: O::MaybeInt, before: O::MaybeInt, case_insensitive: O::MaybeFlag, file_type: O::MaybeText,
      glob: O::MaybeText, head_limit: O::MaybeInt, multiline: O::MaybeFlag, output_mode: MaybeGrepMode, path: O::MaybeText,
      pattern: O::MaybeText, patterns: O::MaybeTexts, show_line_numbers: O::MaybeFlag, target: MaybeTarget })
  | ReadSearchOutput({ reference: str, offset: O::MaybeInt })
  | Glob({ ignore: O::MaybeTexts, path: O::MaybeText, pattern: str, target: MaybeTarget })
  | Ls({ ignore: O::MaybeTexts, path: O::MaybeText, target: MaybeTarget })
pure val unmodeledFileStep: str = "the file session's steps are checked as functions, not driven as a machine that returns a proof"
pure val readTool: Action = { name: "READ", contexts: Set(C::Code, C::Terminal, C::Automation), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [] }
pure val writeTool: Action = { name: "WRITE", contexts: Set(C::Code, C::Terminal, C::Automation), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [
  { name: "filesystem.write", on: "WriteContent", resource: "filesystem.file", binding: Unmodeled(unmodeledFileStep), commit: Durable } ] }
pure val editTool: Action = { name: "EDIT", contexts: Set(C::Code, C::Terminal, C::Automation), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [
  { name: "filesystem.edit", on: "ReplaceText", resource: "filesystem.file", binding: Unmodeled(unmodeledFileStep), commit: Durable } ] }
pure val fileTool: Action = { name: "FILE", contexts: Set(C::Code, C::Terminal, C::Automation), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [
  { name: "filesystem.write", on: "Write", resource: "filesystem.file", binding: Unmodeled(unmodeledFileStep), commit: ProviderAccepted },
  { name: "filesystem.edit", on: "Edit", resource: "filesystem.file", binding: Unmodeled(unmodeledFileStep), commit: Durable } ] }
```

### WEB_FETCH, PUBLIC_WEB_FETCH and CODING_WEB_SEARCH read the public web

WEB_FETCH reads one public HTTPS page, and CODING_WEB_SEARCH searches the
public web. Both are offered to admins in the code, terminal, automation
and web contexts. WEB_FETCH is offered only when public fetching is enabled.
CODING_WEB_SEARCH is offered only when coding search is
enabled and the runtime has no WEB_SEARCH action. An edge host offers
PUBLIC_WEB_FETCH to guests and above in the web and general contexts to read
one public HTTPS page. Each
read here uses the [public web guard](./webGuard.md) and files no effect.
The guard declares no machine, so the actions are declared here.

```quint
type WebFetchInput = FetchPage({ extract: O::MaybeText, url: str })
type PublicWebFetchInput = FetchPublicPage({ extract: O::MaybeText, url: str })
type CodingWebSearchInput = SearchWeb({ query: str })
type CodingWebSearchAvailability = { searchEnabled: bool, webSearchRegistered: bool }
pure def codingWebSearchOffered(availability: CodingWebSearchAvailability): bool =
  availability.searchEnabled and not(availability.webSearchRegistered)
pure val webFetch: Action = { name: "WEB_FETCH", contexts: Set(C::Code, C::Terminal, C::Automation, C::Web), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [] }
pure val publicWebFetch: Action = { name: "PUBLIC_WEB_FETCH", contexts: Set(C::Web, C::General), ownContexts: Set(), role: Z::Guest, via: Map(), machine: reflected, effects: [] }
pure val codingWebSearch: Action = { name: "CODING_WEB_SEARCH", contexts: Set(C::Code, C::Terminal, C::Automation, C::Web), ownContexts: Set(), role: Z::Admin, via: Map(), machine: reflected, effects: [] }
```
