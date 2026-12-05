# Computer use sessions

This area defines the formal rules for desktop, browser, sandbox, and mobile computer-use automation:

- [Sessions](./sessions.md) — session lifecycle, leases, epoch isolation, and observation freshness
- [Approvals](./approvals.md) — approval modes (`full_control`, `smart_approve`, `approve_all`, `off`) and pending approval queue
- [Observation](./observation.md) — dHash change detection, image attachment policy, pixel budgets, coordinate bounds, and bounded history
- [Batching](./batching.md) — multi-step action sequences that reduce LLM round-trips while preserving stop-on-error semantics

## Story: Control an authorized computer session

> As the owner, I can inspect and control a session I selected. A request for a previously closed session cannot affect the current computer or browser tab.

### A command is scoped to one session generation, surface and authorized operation

The shell binds the device, browser or approved remote connector to a session. It validates the initiating principal, screenshot and clipboard access, tab identifiers, and the requested operation before dispatching it to the bound host. The caller supplies the session generation and surface it expects; the shell never fills them in from the session itself. The local computer-use routes carry no per-request principal, so the host principal is their only caller: every session they create is owned by the host principal and every command they send is sent as it. A session owned by another principal therefore refuses route commands.

```quint
type ComputerSurface = LocalDesktop | BrowserSurface | MobileDevice | RemoteDesktop
type ComputerOperation = ReadScreen | ClickTarget | TypeText | WindowControl | ClipboardRead | ClipboardWrite | FileRead | FileWrite | TerminalExecute | BrowserControl | AppControl
type ComputerSession = { sessionId: str, ownerId: str, sessionEpoch: int, surface: ComputerSurface, operations: Set[ComputerOperation], open: bool }
type ComputerCommand = { callerId: str, forSession: str, expectedEpoch: int, forSurface: ComputerSurface, operation: ComputerOperation }
pure def computerCommandAllowed(session: ComputerSession, command: ComputerCommand): bool =
  session.open and session.sessionId != "" and session.ownerId != "" and session.sessionId == command.forSession and
  session.ownerId == command.callerId and session.sessionEpoch == command.expectedEpoch and
  session.surface == command.forSurface and session.operations.contains(command.operation)
pure def lawClosedSessionRefusesCommands(session: ComputerSession, command: ComputerCommand): bool =
  not(session.open) implies not(computerCommandAllowed(session, command))
pure def lawGenerationMismatchRefusesCommands(session: ComputerSession, command: ComputerCommand): bool =
  session.sessionEpoch != command.expectedEpoch implies not(computerCommandAllowed(session, command))
```

### A session grants only the operations its bound target can carry out, and each command is its own operation

Reading or writing files, running terminal commands, driving a browser and acting on an application are distinct operations, never a screen click. A session on the host grants every operation. A session on any other target (sandbox, browser, remote guest) grants none, and cannot be created, until the host registers an executor and a frame provider for that target kind; it never falls through to the host's own desktop or shell. Terminal execution, file deletion and browser script execution are destructive; file and terminal reads are read-only; the other commands mutate. Before asking for approval, the shell refuses a terminal command that matches its dangerous-command filter, a file path on its deny-list, and passes child processes an environment stripped of credentials.

```quint
pure val allOperations: Set[ComputerOperation] = Set(ReadScreen, ClickTarget, TypeText, WindowControl, ClipboardRead, ClipboardWrite, FileRead, FileWrite, TerminalExecute, BrowserControl, AppControl)
pure def grantedOperations(isHostTarget: bool, targetBound: bool): Set[ComputerOperation] =
  if (isHostTarget or targetBound) allOperations else Set()
pure def maySessionCarry(isHostTarget: bool, targetBound: bool, operation: ComputerOperation): bool =
  grantedOperations(isHostTarget, targetBound).contains(operation)
pure def lawUnboundTargetCarriesNothing(operation: ComputerOperation): bool =
  not(maySessionCarry(false, false, operation))
```

### A pending operation accepts only the observation for its own identifier and session generation

The remote or local shell authenticates the observation source. Cancelled or stale operations leave the latest observed session state untouched.

```quint
type OperationObservation = { observedSession: str, observedEpoch: int, operationId: str }
pure def acceptsComputerObservation(session: ComputerSession, currentOperation: str, observation: OperationObservation): bool =
  session.open and currentOperation != "" and observation.operationId == currentOperation and
  observation.observedSession == session.sessionId and observation.observedEpoch == session.sessionEpoch
pure def lawStaleOperationCannotProduceObservation(session: ComputerSession, currentOperation: str, observation: OperationObservation): bool =
  observation.operationId != currentOperation implies not(acceptsComputerObservation(session, currentOperation, observation))
pure val sessionValues = Set({ sessionId: "desk-1", ownerId: "owner", sessionEpoch: 2, surface: LocalDesktop, operations: Set(ReadScreen, ClickTarget), open: true }, { sessionId: "desk-1", ownerId: "owner", sessionEpoch: 3, surface: BrowserSurface, operations: Set(ReadScreen), open: false })
pure val commandValues = Set({ callerId: "owner", forSession: "desk-1", expectedEpoch: 2, forSurface: LocalDesktop, operation: ReadScreen }, { callerId: "other", forSession: "desk-1", expectedEpoch: 1, forSurface: RemoteDesktop, operation: ClipboardRead })
pure val observationValues = Set({ observedSession: "desk-1", observedEpoch: 2, operationId: "capture-1" }, { observedSession: "desk-1", observedEpoch: 1, operationId: "old" })
```

### Terminating an app names one exact process and never the agent itself

`kill_app` takes one exact process name. A name that is empty, starts with an
option dash, or carries a path separator or pattern character is refused, and
so is a name the agent's own process answers to; the host then matches the
name exactly, never as a pattern over command lines.

```quint
pure def killTargetAllowed(empty: bool, patternLike: bool, ownProcess: bool): bool =
  not(empty) and not(patternLike) and not(ownProcess)
pure def lawOwnProcessNeverKilled(empty: bool, patternLike: bool): bool =
  not(killTargetAllowed(empty, patternLike, true))
pure def lawPatternNeverKilled(empty: bool, ownProcess: bool): bool =
  not(killTargetAllowed(empty, true, ownProcess))
```

### A window command acts on the matched window with the host's own tool, or fails

Each window command maps to one host operation on the matched window, addressed
by its identifier (or, on macOS, by its title within its application). The host
reports a command as done only after that tool ran it; a command the tool cannot
perform, or a move or resize without its coordinates or size, fails as
unsupported, never as a different command or a no-op. Arranging windows has no
host tool. `xdotool` cannot maximize or restore, and closing on Windows posts
the window a close message.

```quint
type HostWindowAction = WindowFocus | WindowMinimize | WindowMaximize | WindowRestore | WindowClose | WindowMove | WindowSetBounds | WindowArrange
type HostWindowTool = MacSystemEvents | LinuxWmctrl | LinuxXdotool | WindowsUser32
pure def hostWindowActionSupported(tool: HostWindowTool, windowAction: HostWindowAction): bool =
  if (windowAction == WindowArrange) false
  else if (tool == LinuxXdotool) not(windowAction == WindowMaximize or windowAction == WindowRestore)
  else true
pure def lawArrangeIsNeverReportedDone(tool: HostWindowTool): bool =
  not(hostWindowActionSupported(tool, WindowArrange))
```

### COMPUTER_USE, WINDOW, CLIPBOARD and COMPUTER_USE_AGENT act on the owner's computer

Only the owner drives the computer. COMPUTER_USE runs one desktop verb, or a
batch of steps in one turn. Its verbs read the screen, move or press the
pointer at a point, type text, press keys, and open, launch or end apps, each
with the fields a batch step of that verb reads. A screenshot is the verb when
the model names none. An approve or deny reply that the owner sends in
chat resolves its pending command before any verb runs. Each of
`resolve_approval`, `approve` and `deny` reads the decision in the owner's
reply and only settles the pending command named there. WINDOW lists and
queries windows and can focus, switch
to, move, resize, minimize, maximize, restore or close them where the host
supports the operation. The arrangement request is unsupported on every
host. CLIPBOARD reads or writes the host clipboard. COMPUTER_USE_AGENT
pursues one goal, observing and acting until it finishes or a budget stops
it. Each command waits on the approval mode. The host takes input, window and clipboard
commands without a receipt that a later turn could check, so each action
files nothing.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
import observation as V from "./observation"
import batching as B from "./batching"
type ComputerUseInput =
  | Approve
  | Batch({ steps: List[B::BatchStep], stopOnError: O::MaybeFlag })
  | Click({ button: B::MaybeButton, coordinate: List[int], displayId: O::MaybeInt })
  | ClickWithModifiers({ coordinate: List[int], displayId: O::MaybeInt, modifiers: B::MaybeModifiers })
  | Deny
  | DetectElements
  | DoubleClick({ coordinate: List[int], displayId: O::MaybeInt })
  | Drag({ button: B::MaybeButton, coordinate: V::MaybePoint, displayId: O::MaybeInt, path: V::MaybePath, startCoordinate: V::MaybePoint })
  | GetCursorPosition
  | Key({ key: str })
  | KeyCombo({ key: str })
  | KeyDown({ key: str })
  | KeyUp({ key: str })
  | KillApp({ app: str })
  | Launch({ app: str, appArgs: O::MaybeTexts })
  | MiddleClick({ coordinate: List[int], displayId: O::MaybeInt })
  | MouseDown({ button: B::MaybeButton, coordinate: List[int], displayId: O::MaybeInt })
  | MouseMove({ coordinate: List[int], displayId: O::MaybeInt })
  | MouseUp({ button: B::MaybeButton, coordinate: List[int], displayId: O::MaybeInt })
  | Ocr
  | Open({ target: str })
  | ResolveApproval
  | RightClick({ coordinate: List[int], displayId: O::MaybeInt })
  | Screenshot
  | Scroll({ coordinate: V::MaybePoint, displayId: O::MaybeInt, scrollAmount: O::MaybeInt, scrollDirection: V::MaybeScrollDirection })
  | SetValue({ text: str })
  | Type({ text: str })
type Arrangement = Cascade | Horizontal | Tile | Vertical
type MaybeArrangement = NoArrangement | SomeArrangement({ given: Arrangement })
type WindowToolInput =
  | Arrange({ arrangement: MaybeArrangement })
  | Close({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | Focus({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | GetApplicationWindows({ appName: str })
  | GetCurrentWindowId
  | GetWindowPosition({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | GetWindowSize({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | ListWindows
  | Maximize({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | Minimize({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | Move({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText, x: int, y: int })
  | Restore({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
  | SetBounds({ appName: O::MaybeText, height: int, width: int, windowId: O::MaybeText, windowTitle: O::MaybeText, x: int, y: int })
  | Switch({ appName: O::MaybeText, windowId: O::MaybeText, windowTitle: O::MaybeText })
type ClipboardToolInput = Read | Write({ text: str })
type ImagePolicy = Always | Never | OnEscalation
type MaybeImagePolicy = NoImagePolicy | SomeImagePolicy({ given: ImagePolicy })
type ComputerUseAgentInput = PursueGoal({ goal: str, imagePolicy: MaybeImagePolicy, imageRetentionLast: O::MaybeInt, maxDurationMs: O::MaybeInt, maxSteps: O::MaybeInt, streamProgress: O::MaybeFlag })
pure val computerUse: Action = { name: "COMPUTER_USE", contexts: Set(C::Admin, C::Automation, C::Browser, C::Files, C::ScreenTime, C::Terminal), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val windowTool: Action = { name: "WINDOW", contexts: Set(C::Automation, C::ScreenTime), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val clipboardTool: Action = { name: "CLIPBOARD", contexts: Set(C::Automation, C::Files, C::ScreenTime), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val computerUseAgent: Action = { name: "COMPUTER_USE_AGENT", contexts: Set(C::Admin, C::Automation, C::ScreenTime), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```
