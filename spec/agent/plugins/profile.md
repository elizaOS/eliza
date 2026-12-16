# Plugin plan

The plugins one agent process loads, in what order, and when the plan stops
boot. The launch's policy (`spec/agent/host/launch.md`) names the load list,
the optional product plugin and the allowed actions; the launch also gives
the privacy switches and an optional workflow worker, and the bundle says
which plugins were compiled into it. Registration of each plugin is core
plugins' (`spec/core/plugins.md`); the action allowlist and its umbrella
rules are [action planning](../../core/actionPlanning.md), used here and not
restated. A refused plan ends the process with the `Config` exit class of
the launch.

## Story: Load only the plugins my product lists

> As the maker of a product, I want my agent to load exactly the plugins my
> launch lists, so that no plugin I did not choose ever reaches my users.

### A load list names only plugins the bundle carries or the agent's own modules

The agent's own optional modules are named plugins like any other, and a
module's actions and routes exist only when the load list names it:

| Module `@elizaos/agent/…` | Registers |
|---|---|
| `basic-actions` | `CALCULATE`: arithmetic only, no I/O, for a User caller |
| `device-actions` | `PROPOSE_DEVICE_ACTION`, for an Owner caller: one operation proposed to the enrolled device for review ([device requests](../deviceActions/index.md)); it runs nothing itself |
| `approvals` | `/api/approvals` ([approvals](../approvals.md)) |
| `notifications` | `/api/notifications` ([notifications](../notifications.md)) |
| `views` | `VIEWS` and `/api/views` ([views](../views.md)) |
| `reply-draft` | `/api/messages/reply-draft` ([reply draft](../deviceActions/replyDraft.md)) |
| `triggers` | `/api/triggers` ([triggers](../schedule/triggers.md)) |
| `scheduled-tasks` | `/api/scheduled-tasks` ([scheduled tasks](../schedule/scheduledTasks.md)) |
| `tasks` | `/api/tasks`, the owner's interactive task ([tasks](../tasks/index.md)) |
| `surface` | `/api/surface` ([surface channel](../surfaceChannel.md)) |

A name that is neither one of these nor a bundled package refuses boot. A bundled
package whose plugin needs a device service only the host supplies (local
inference's engine) is a hosted module: the bundle carries its package, the
host hands the agent its module factory, and it loads like the agent's own
modules, from that factory with the launch's module context. A hosted module
the bundle does not carry, or one named like an agent module, refuses boot.

```quint
import actionPlanning as AP from "../../core/actionPlanning"
import roles as Z from "../../core/roles"
import launch.* from "../host/launch"
type WorkerLaunch = NoWorkerNamed | WorkerNamed({ digest: str })
type WorkerState = NoWorker | Unverified({ expected: str }) | Verified({ pinned: str })
type PlanFailure = UnknownPlugin | ReservedPlugin | MissingProduct | RouteClaimed | StaleAllowlist | WorkerMismatch | ActionClaimed
type PlanPhase = Choosing | Registering | Ready | Refused({ cause: PlanFailure })
type ProcessValue = PlainSetting | DeviceCredential | LaunchToken | SealingKey
type ProductStep = WithoutProduct | ProductPending({ name: str }) | ProductRegistered({ name: str })
type SwapState = Idle | Swapping({ name: str, priorActions: Set[str] }) | RetireForRecovery
type SwapOutcome = NoSwap | Swapped({ name: str, generation: int }) | Restored({ name: str, cause: PlanFailure }) | Unregistered({ name: str })
type PluginPlan = { phase: PlanPhase, bundled: Set[str], privacyOn: bool, product: ProductStep, order: List[str], next: int, allowed: Set[str], actions: Set[str], moduleRoutes: Set[str], productRoutes: Set[str], worker: WorkerState, workerEnv: Set[ProcessValue], workerRuns: int, swap: SwapState, lastSwap: SwapOutcome, generations: str -> int }
pure val initial: PluginPlan = { phase: Choosing, bundled: Set(), privacyOn: false, product: WithoutProduct, order: List(), next: 0, allowed: Set(), actions: Set(), moduleRoutes: Set(), productRoutes: Set(), worker: NoWorker, workerEnv: Set(), workerRuns: 0, swap: Idle, lastSwap: NoSwap, generations: Map() }
pure val builtinModules = Set("@elizaos/agent/basic-actions", "@elizaos/agent/approvals", "@elizaos/agent/notifications", "@elizaos/agent/views", "@elizaos/agent/device-actions", "@elizaos/agent/reply-draft", "@elizaos/agent/triggers", "@elizaos/agent/scheduled-tasks", "@elizaos/agent/tasks", "@elizaos/agent/surface")
pure val proposeDeviceAction: AP::ActionDecl = { name: "PROPOSE_DEVICE_ACTION", subactions: List(), minRole: Z::Owner }
pure def available(bundled: Set[str]): Set[str] = bundled.union(builtinModules)
pure def productName(policy: LaunchPolicy): str = {
  val product = policy.productPlugin
  match product { | NamedProductPlugin(p) => p.name | _ => "" }
}
pure def lawUnknownPluginRefusesBoot(bundled: Set[str], policy: LaunchPolicy): bool =
  policy.pluginsLoad.some(n => not(available(bundled).contains(n))) implies planPhase(bundled, policy) != Registering
pure def sometimesUnknownPluginRefused(s: PluginPlan): bool = s.phase == Refused({ cause: UnknownPlugin })
```

### CALCULATE works out one arithmetic expression for any member and changes nothing

`CALCULATE` is offered in the general context to members. It takes the
expression to work out, reads nothing outside it and files nothing.

```quint
import agent.* from "../../kinds/agent"
type CalculateActionInput = | Calculate({ expression: str })
pure val calculateAction: Action = { name: "CALCULATE", contexts: Set(C::General), ownContexts: Set(), role: Z::User, via: Map(), machine: reflected, effects: [] }
```

### PROPOSE_DEVICE_ACTION offers one typed device operation for the owner and runs nothing itself

`PROPOSE_DEVICE_ACTION` is offered in the general context to the owner. It
takes one device operation to propose to the enrolled device, narrows its
offered forms to the turn, and performs no device operation itself.

```quint
type DeviceProposalActionInput = | Propose({ operation: str })
pure val deviceProposalAction: Action = { name: "PROPOSE_DEVICE_ACTION", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```

### Storage, the cloud link and the privacy service are reserved and cannot be listed

They are the agent's own; a load list that names one, or a product plugin
named like one of them or like an agent module, refuses boot.

```quint
pure val storagePlugin = "@elizaos/agent/storage"
pure val cloudLinkPlugin = "@elizaos/agent/cloud"
pure val privacyPlugin = "@elizaos/core/privacy"
pure val fixedPlugins = Set("@elizaos/agent/storage", "@elizaos/agent/cloud", "@elizaos/core/privacy")
pure def reserved(name: str): bool = fixedPlugins.contains(name) or builtinModules.contains(name)
pure def planPhase(bundled: Set[str], policy: LaunchPolicy): PlanPhase = {
  val name = productName(policy)
  if (policy.pluginsLoad.some(n => fixedPlugins.contains(n)) or reserved(name)) Refused({ cause: ReservedPlugin })
  else if (policy.pluginsLoad.some(n => not(available(bundled).contains(n)))) Refused({ cause: UnknownPlugin })
  else if (name != "" and not(bundled.contains(name))) Refused({ cause: MissingProduct })
  else Registering
}
pure def lawListedFixedPluginRefusesBoot(bundled: Set[str], policy: LaunchPolicy): bool =
  policy.pluginsLoad.some(n => fixedPlugins.contains(n)) implies planPhase(bundled, policy) == Refused({ cause: ReservedPlugin })
pure def sometimesListedFixedPluginRefused(s: PluginPlan): bool = s.phase == Refused({ cause: ReservedPlugin })
```

### Storage loads first, then the cloud link, the privacy service, the listed plugins in order and the product plugin last

The privacy service loads when any of `secretSwap`, `piiSwap` or
`localPiiRedaction` is on. Both PII switches enable substitution on model
calls. The local switch controls whether the assigned detector participates.
When omitted it follows `piiSwap`. Turning off the detector leaves ordinary
PII substitution on when `piiSwap` is on. Stable references hold whenever
secret swap is on
([secret session](../../core/secretSession.md)), with no setting of their
own. Each plugin registers through core plugins in
this order, one at a time, and the product plugin registers only after every
other plugin has. The plan starts from an admitted launch policy, which
names each plugin once and never names the product plugin in the load list,
so no plugin is planned twice.

```quint
pure val messageServiceActions = Set("REPLY", "IGNORE", "NONE")
pure def distinct(xs: List[str]): bool = xs.every(x => xs.select(y => y == x).length() == 1)
pure def planOrder(load: List[str], privacyOn: bool): List[str] =
  List(storagePlugin, cloudLinkPlugin).concat(if (privacyOn) List(privacyPlugin) else List()).concat(load)
pure val bundledValues = Set(Set("@elizaos/plugin-workflow", "product"), Set("@elizaos/plugin-workflow"))
pure val policyValues = Set(
  { actionsAllowed: Set("REPLY"), pluginsLoad: List(), productPlugin: NoProductPlugin },
  { actionsAllowed: Set("REPLY", "CALCULATE"), pluginsLoad: List("@elizaos/agent/basic-actions"), productPlugin: NamedProductPlugin({ name: "product" }) },
  { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) },
  { actionsAllowed: Set("REPLY", "RENAMED"), pluginsLoad: List(), productPlugin: NoProductPlugin },
  { actionsAllowed: Set("REPLY"), pluginsLoad: List("@elizaos/plugin-wallet"), productPlugin: NoProductPlugin },
  { actionsAllowed: Set("REPLY"), pluginsLoad: List("@elizaos/agent/storage"), productPlugin: NoProductPlugin },
  { actionsAllowed: Set("REPLY"), pluginsLoad: List(), productPlugin: NamedProductPlugin({ name: "@elizaos/agent/tasks" }) })
pure val workerLaunchValues = Set(NoWorkerNamed, WorkerNamed({ digest: "aa" }))
pure def canChoosePlan(s: PluginPlan, bundled: Set[str], policy: LaunchPolicy, privacyOn: bool, workerLaunch: WorkerLaunch): bool =
  s.phase == Choosing and not(bundled.contains("")) and policyAdmitted(policy)
pure def choosePlan(s: PluginPlan, bundled: Set[str], policy: LaunchPolicy, privacyOn: bool, workerLaunch: WorkerLaunch): PluginPlan = {
  val phase = planPhase(bundled, policy)
  val name = productName(policy)
  if (phase != Registering) { ...s, phase: phase }
  else { ...initial, phase: Registering, bundled: bundled, privacyOn: privacyOn, order: planOrder(policy.pluginsLoad, privacyOn),
    allowed: policy.actionsAllowed, actions: messageServiceActions,
    product: if (name == "") WithoutProduct else ProductPending({ name: name }),
    worker: match workerLaunch { | WorkerNamed(w) => Unverified({ expected: w.digest }) | NoWorkerNamed => NoWorker } }
}
pure def productRegistered(stage: ProductStep): bool = match stage { | ProductRegistered(p) => true | _ => false }
pure def productPending(stage: ProductStep): bool = match stage { | ProductPending(p) => true | _ => false }
pure def alwaysStorageThenCloudLinkLoadFirst(s: PluginPlan): bool =
  s.order.length() > 0 implies (s.order.nthOr(0, "") == storagePlugin and s.order.nthOr(1, "") == cloudLinkPlugin)
pure def alwaysProductRegistersAfterEveryOtherPlugin(s: PluginPlan): bool = productRegistered(s.product) implies s.next == s.order.length()
pure def alwaysNextWithinPlan(s: PluginPlan): bool = s.next >= 0 and s.next <= s.order.length()
pure def alwaysPlannedPluginsAreAvailable(s: PluginPlan): bool = s.order.every(n => fixedPlugins.contains(n) or available(s.bundled).contains(n))
pure def alwaysPrivacyServiceFollowsTheSwitch(s: PluginPlan): bool = s.order.length() > 0 implies (s.order.includes(privacyPlugin) iff s.privacyOn)
pure def alwaysNoPluginPlannedTwice(s: PluginPlan): bool = distinct(s.order)
pure def sometimesReadyWithProductAndPrivacy(s: PluginPlan): bool = s.phase == Ready and s.privacyOn and productRegistered(s.product)
```

### A refused plan loads nothing more

```quint
pure def isRefused(phase: PlanPhase): bool = match phase { | Refused(r) => true | _ => false }
pure def stepRefusalIsFinal(before: PluginPlan, after: PluginPlan): bool =
  isRefused(before.phase) implies (after.phase == before.phase and after.next == before.next and after.workerRuns == before.workerRuns)
```

## Story: Register my product's own actions and routes

> As the maker of a product, I want my own plugin to add its actions and
> routes to the agent, so that my product's abilities run beside Eliza's
> without taking over any of the agent's own.

### The product plugin must be in the bundle

```quint
pure def lawPlannedProductIsBundled(bundled: Set[str], policy: LaunchPolicy): bool =
  (planPhase(bundled, policy) == Registering and productName(policy) != "") implies bundled.contains(productName(policy))
pure def sometimesMissingProductRefused(s: PluginPlan): bool = s.phase == Refused({ cause: MissingProduct })
```

### A product route never claims a route prefix an agent module owns

Each registration names its actions and the route prefixes its routes fall
under. A product route under a prefix that storage, the cloud link or one of
the agent's own modules registered refuses boot; the product plugin, which
registers last, cannot be shadowed by a later module.

```quint
pure val actionsValues = Set(Set(), Set("REPLY"), Set("CALCULATE"), Set("PRODUCT_ACTION"))
pure val routesValues = Set(Set(), Set("/api/tasks"), Set("/api/product"))
pure def agentModule(name: str): bool = name == storagePlugin or name == cloudLinkPlugin or builtinModules.contains(name)
pure def overlaps(a: Set[str], b: Set[str]): bool = a.exists(r => b.contains(r))
pure def canRegisterNext(s: PluginPlan, actions: Set[str], routes: Set[str]): bool = s.phase == Registering and s.next < s.order.length()
pure def registerNext(s: PluginPlan, actions: Set[str], routes: Set[str]): PluginPlan = {
  val name = s.order.nthOr(s.next, "")
  { ...s, next: s.next + 1, actions: s.actions.union(actions), moduleRoutes: if (agentModule(name)) s.moduleRoutes.union(routes) else s.moduleRoutes }
}
pure def canRegisterProduct(s: PluginPlan, actions: Set[str], routes: Set[str]): bool =
  s.phase == Registering and s.next == s.order.length() and productPending(s.product)
pure def registerProduct(s: PluginPlan, actions: Set[str], routes: Set[str]): PluginPlan = {
  val stage = s.product
  match stage {
    | ProductPending(p) => if (overlaps(routes, s.moduleRoutes)) { ...s, phase: Refused({ cause: RouteClaimed }) }
        else { ...s, product: ProductRegistered({ name: p.name }), actions: s.actions.union(actions), productRoutes: routes }
    | _ => s
  }
}
pure def alwaysOnlyARegisteredProductHasRoutes(s: PluginPlan): bool = s.productRoutes.size() > 0 implies productRegistered(s.product)
pure def alwaysProductRoutesAvoidModuleRoutes(s: PluginPlan): bool = not(overlaps(s.productRoutes, s.moduleRoutes))
pure def sometimesProductRouteRefused(s: PluginPlan): bool = s.phase == Refused({ cause: RouteClaimed })
```

### The agent is ready only when every allowed action is registered

When the last plugin has registered, the launch's allowlist goes through
core's boot check against every registered action, the message service's
`REPLY`, `IGNORE` and `NONE` included; a stale allowlist refuses boot.

```quint
pure def allowlistAdmitted(s: PluginPlan): bool =
  AP::allowlistBoot({ present: true, blank: false, parses: true, names: s.allowed }, s.actions) == AP::AllowlistAdmitted
pure def awaitingWorker(worker: WorkerState): bool = match worker { | Unverified(w) => true | _ => false }
pure def canFinishPlan(s: PluginPlan): bool = s.phase == Registering and s.next == s.order.length() and not(productPending(s.product)) and not(awaitingWorker(s.worker))
pure def finishPlan(s: PluginPlan): PluginPlan = { ...s, phase: if (allowlistAdmitted(s)) Ready else Refused({ cause: StaleAllowlist }) }
pure def alwaysReadyLoadedTheWholePlan(s: PluginPlan): bool =
  s.phase == Ready implies (s.next == s.order.length() and not(productPending(s.product)) and allowlistAdmitted(s) and not(awaitingWorker(s.worker)))
pure def sometimesStaleAllowlistRefused(s: PluginPlan): bool = s.phase == Refused({ cause: StaleAllowlist })
```

## Story: Run my workflows only in the pinned worker

> As the maker of a product, I want workflows to run only in the worker my
> launch pinned, so that no other program runs with my user's data.

### The worker is installed only after its executable digest matches the launch

The shell reads the executable under the launch's `runtimeDir` and passes
its SHA-256; a different digest refuses boot.

```quint
pure val digestValues = Set("aa", "bb")
pure def expectedDigest(worker: WorkerState): str = match worker { | Unverified(w) => w.expected | _ => "" }
pure def canVerifyWorker(s: PluginPlan, digest: str): bool = s.phase == Registering and awaitingWorker(s.worker)
pure def verifyWorker(s: PluginPlan, digest: str): PluginPlan =
  if (digest == expectedDigest(s.worker)) { ...s, worker: Verified({ pinned: digest }) } else { ...s, phase: Refused({ cause: WorkerMismatch }) }
pure def sometimesWorkerMismatchRefused(s: PluginPlan): bool = s.phase == Refused({ cause: WorkerMismatch })
```

### The worker never receives the credential, the launch token or the storage key

The shell offers the worker the process environment; only plain settings
pass.

```quint
pure val offeredValues = Set(Set(PlainSetting), Set(PlainSetting, DeviceCredential, LaunchToken, SealingKey))
pure def workerVerified(worker: WorkerState): bool = match worker { | Verified(w) => true | _ => false }
pure def swapRetired(w: SwapState): bool = match w { | RetireForRecovery => true | _ => false }
pure def canSpawnWorker(s: PluginPlan, offered: Set[ProcessValue]): bool = s.phase == Ready and not(swapRetired(s.swap)) and workerVerified(s.worker)
pure def spawnWorker(s: PluginPlan, offered: Set[ProcessValue]): PluginPlan =
  { ...s, workerEnv: s.workerEnv.union(offered.filter(v => v == PlainSetting)), workerRuns: s.workerRuns + 1 }
pure def alwaysWorkerGetsNoSecret(s: PluginPlan): bool = s.workerEnv.forall(v => v == PlainSetting)
pure def alwaysOnlyAVerifiedWorkerRuns(s: PluginPlan): bool = s.workerRuns >= 0 and (s.workerRuns > 0 implies (s.phase == Ready and workerVerified(s.worker)))
pure def sometimesWorkerRan(s: PluginPlan): bool = s.workerRuns > 0
```

### Host runtime services register with storage before every listed plugin, never under an agent service's name, and a pinned worker is the workflow-worker service

A plugin finds its host's bridges by runtime service name, so the agent
registers them with its storage plugin, ahead of every listed plugin. The
runtime starts a service only after every plugin has initialized, so a
plugin looks a bridge up each time it uses one and never keeps what it
found while initializing. When the launch pins a worker the agent registers
`workflow-worker`, whose `spawnWorker` runs the verified worker under the
rules above and refuses until the agent is ready. Every other bridge comes
from the consumer: `runAgentCli({ runtimeServices, hostServices })` hands
each the resident host, its state directory and the launch's `environment`
(empty in the load smoke), and `runtimeServices` returns service classes
over it, as a consumer entry does for `workflow-device` (the enrolled
phone's device steps) and `workflow-native-digests` (reviewed native digest
sources). A host service
with an empty name, or one an agent service or another host service
already uses (`task`, `agent_event`, `publishEvent`, `cloud`,
`notification`, `workflow-worker` with a pinned worker), refuses boot with
`Config`.

```quint
pure val workflowWorkerService = "workflow-worker"
pure val agentServiceNames = Set("task", "agent_event", "publishEvent", "cloud", "notification")
pure def ownedServiceNames(pinnedWorker: bool): Set[str] =
  if (pinnedWorker) agentServiceNames.union(Set(workflowWorkerService)) else agentServiceNames
pure def hostServicesAdmitted(names: List[str], pinnedWorker: bool): bool =
  names.every(n => n != "" and not(ownedServiceNames(pinnedWorker).contains(n))) and distinct(names)
pure val namesValues = Set(List(), List("workflow-device", "workflow-native-digests"), List("workflow-worker"), List("cloud"), List("workflow-device", "workflow-device"))
pure val pinnedWorkerValues = Set(true, false)
pure def lawAHostServiceNeverTakesAnAgentServiceName(names: List[str], pinnedWorker: bool): bool =
  hostServicesAdmitted(names, pinnedWorker) implies names.every(n => not(ownedServiceNames(pinnedWorker).contains(n)))
pure def lawAPinnedWorkerOwnsTheWorkerService(names: List[str]): bool =
  names.includes(workflowWorkerService) implies not(hostServicesAdmitted(names, true))
pure def lawTheWorkflowBridgesAreHostServices(pinnedWorker: bool): bool =
  hostServicesAdmitted(List("workflow-device", "workflow-native-digests"), pinnedWorker)
```

## Story: Swap a listed plugin's code while the agent runs

> As a developer of a plugin, I want a saved change to my plugin to replace
> it inside the agent that is running, keeping the conversation, the
> database and every other plugin, so that I see the change without a
> restart, and a change that would break the agent never replaces what runs.

### Only a loaded plugin that is not reserved is swapped, one at a time, while the agent is ready

A swap replaces one listed plugin or the product plugin: the shell names it
with the actions it registered, unloads it through core plugins and
registers the new code. Storage, the cloud link, the privacy service and the
agent's own modules are reserved and are never swapped; a change to them
restarts the agent.

```quint
pure val nameValues = Set("product", "@elizaos/plugin-workflow", "@elizaos/agent/tasks", "@elizaos/agent/storage")
pure val priorActionsValues = Set(Set(), Set("PRODUCT_ACTION"))
pure val listAcceptedValues = Set(true, false)
pure def swapIdle(w: SwapState): bool = match w { | Idle => true | _ => false }
pure def swapping(w: SwapState): bool = match w { | Swapping(x) => true | _ => false }
pure def swapName(w: SwapState): str = match w { | Swapping(x) => x.name | _ => "" }
pure def isProduct(s: PluginPlan, name: str): bool = {
  val stage = s.product
  match stage { | ProductRegistered(p) => p.name == name | _ => false }
}
pure def loaded(s: PluginPlan, name: str): bool = s.order.includes(name) or isProduct(s, name)
pure def canBeginSwap(s: PluginPlan, name: str, priorActions: Set[str]): bool =
  s.phase == Ready and swapIdle(s.swap) and loaded(s, name) and not(reserved(name))
pure def beginSwap(s: PluginPlan, name: str, priorActions: Set[str]): PluginPlan = { ...s, swap: Swapping({ name: name, priorActions: priorActions }) }
pure def alwaysOnlyALoadedUnreservedPluginIsSwapped(s: PluginPlan): bool =
  swapping(s.swap) implies (s.phase == Ready and loaded(s, swapName(s.swap)) and not(reserved(swapName(s.swap))))
pure def sometimesSwapping(s: PluginPlan): bool = swapping(s.swap)
```

### A swap that claims another owner's route or action, or leaves the allowlist stale, restores the plugin it replaced

The new code's actions may not take a name another plugin or the message
service registered, and its routes may not fall under a prefix an agent
module owns or, for a listed plugin, one the product owns, and the route
list the router would then serve must be accepted whole. Its actions must
still cover the launch's allowlist. Otherwise the agent registers the
replaced plugin again and keeps its actions, routes and generation; when the
new code fails to register and its predecessor is available again, the new
plugin is reported unregistered. If the predecessor also fails to register,
the host retires that instance. It admits no new swaps or worker starts,
closes the agent and asks the supervisor to replace it. A swap that passes serves the new code as the
plugin's next generation.

```quint
pure def productSwap(s: PluginPlan): bool = isProduct(s, swapName(s.swap))
pure def swapRivals(s: PluginPlan): Set[str] = if (productSwap(s)) s.moduleRoutes else s.moduleRoutes.union(s.productRoutes)
pure def swappedPlan(actions: Set[str], s: PluginPlan, routes: Set[str]): PluginPlan = {
  val w = s.swap
  match w {
    | Swapping(x) => { ...s, swap: Idle, actions: s.actions.exclude(x.priorActions).union(actions),
        productRoutes: if (productSwap(s)) routes else s.productRoutes }
    | _ => s
  }
}
pure def swapClaims(s: PluginPlan, actions: Set[str], routes: Set[str], listAccepted: bool): SwapOutcome = {
  val pending = s.swap
  match pending {
  | Swapping(w) =>
    if (not(listAccepted) or overlaps(routes, swapRivals(s))) Restored({ name: w.name, cause: RouteClaimed })
    else if (overlaps(actions, s.actions.exclude(w.priorActions))) Restored({ name: w.name, cause: ActionClaimed })
    else if (not(allowlistAdmitted(swappedPlan(actions, s, routes)))) Restored({ name: w.name, cause: StaleAllowlist })
    else Swapped({ name: w.name, generation: s.generations.getOr(w.name, 1) + 1 })
  | _ => NoSwap
  }
}
pure def canFinishSwap(s: PluginPlan, actions: Set[str], routes: Set[str], listAccepted: bool): bool = s.phase == Ready and swapping(s.swap)
pure def finishSwap(s: PluginPlan, actions: Set[str], routes: Set[str], listAccepted: bool): PluginPlan = {
  val verdict = swapClaims(s, actions, routes, listAccepted)
  match verdict {
    | Swapped(w) => { ...swappedPlan(actions, s, routes), lastSwap: verdict, generations: s.generations.put(w.name, w.generation) }
    | _ => { ...s, swap: Idle, lastSwap: verdict }
  }
}
pure def canFailSwap(s: PluginPlan, restored: bool): bool = s.phase == Ready and swapping(s.swap)
pure def failSwap(s: PluginPlan, restored: bool): PluginPlan = {
  ...s, swap: if (restored) Idle else RetireForRecovery, lastSwap: Unregistered({ name: swapName(s.swap) }),
}
pure def lawFailedRestorationRetiresTheRuntime(s: PluginPlan): bool =
  canFailSwap(s, false) implies swapRetired(failSwap(s, false).swap)
pure def lawARetiringRuntimeStartsNoNewWork(s: PluginPlan, name: str, offered: Set[ProcessValue]): bool =
  swapRetired(s.swap) implies (not(canBeginSwap(s, name, Set())) and not(canSpawnWorker(s, offered)))
pure def isSwapped(o: SwapOutcome): bool = match o { | Swapped(w) => true | _ => false }
pure def stepAFailedSwapKeepsThePlan(before: PluginPlan, after: PluginPlan): bool =
  (swapping(before.swap) and swapIdle(after.swap) and not(isSwapped(after.lastSwap))) implies
    (after.actions.subseteq(before.actions) and before.actions.subseteq(after.actions)
      and after.productRoutes.subseteq(before.productRoutes) and before.productRoutes.subseteq(after.productRoutes)
      and after.moduleRoutes.subseteq(before.moduleRoutes) and before.moduleRoutes.subseteq(after.moduleRoutes)
      and after.generations == before.generations)
pure def sometimesSwapped(s: PluginPlan): bool = isSwapped(s.lastSwap)
pure def sometimesSwapRouteRefused(s: PluginPlan): bool = s.lastSwap == Restored({ name: "product", cause: RouteClaimed })
pure def swapRefusedFor(o: SwapOutcome, cause: PlanFailure): bool = match o { | Restored(w) => w.cause == cause | _ => false }
pure def swapUnregistered(o: SwapOutcome): bool = match o { | Unregistered(w) => true | _ => false }
pure def sometimesSwapActionRefused(s: PluginPlan): bool = swapRefusedFor(s.lastSwap, ActionClaimed)
pure def sometimesSwapUnregistered(s: PluginPlan): bool = swapUnregistered(s.lastSwap)
pure val eval_witness_sometimesSwapped = (
  ("choosePlan", Set("@elizaos/plugin-workflow", "product"), { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) }, false, NoWorkerNamed),
  ("registerNext", Set(), Set()), ("registerNext", Set(), Set()), ("registerNext", Set(), Set("/api/tasks")), ("registerNext", Set(), Set()),
  ("registerProduct", Set("PRODUCT_ACTION"), Set("/api/product")), "finishPlan",
  ("beginSwap", "product", Set("PRODUCT_ACTION")), ("finishSwap", Set("PRODUCT_ACTION"), Set("/api/product"), true)
)
pure val eval_witness_sometimesSwapRouteRefused = (
  ("choosePlan", Set("@elizaos/plugin-workflow", "product"), { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) }, false, NoWorkerNamed),
  ("registerNext", Set(), Set()), ("registerNext", Set(), Set()), ("registerNext", Set(), Set("/api/tasks")), ("registerNext", Set(), Set()),
  ("registerProduct", Set("PRODUCT_ACTION"), Set("/api/product")), "finishPlan",
  ("beginSwap", "product", Set("PRODUCT_ACTION")), ("finishSwap", Set("PRODUCT_ACTION"), Set("/api/tasks"), true)
)
pure val eval_witness_sometimesSwapActionRefused = (
  ("choosePlan", Set("@elizaos/plugin-workflow", "product"), { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) }, false, NoWorkerNamed),
  ("registerNext", Set(), Set()), ("registerNext", Set(), Set()), ("registerNext", Set(), Set("/api/tasks")), ("registerNext", Set(), Set()),
  ("registerProduct", Set("PRODUCT_ACTION"), Set("/api/product")), "finishPlan",
  ("beginSwap", "@elizaos/plugin-workflow", Set()), ("finishSwap", Set("REPLY"), Set(), true)
)
pure val eval_witness_sometimesSwapUnregistered = (
  ("choosePlan", Set("@elizaos/plugin-workflow", "product"), { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) }, false, NoWorkerNamed),
  ("registerNext", Set(), Set()), ("registerNext", Set(), Set()), ("registerNext", Set(), Set("/api/tasks")), ("registerNext", Set(), Set()),
  ("registerProduct", Set("PRODUCT_ACTION"), Set("/api/product")), "finishPlan",
  ("beginSwap", "@elizaos/plugin-workflow", Set()), ("failSwap", true)
)
pure val eval_witness_sometimesSwapping = (
  ("choosePlan", Set("@elizaos/plugin-workflow", "product"), { actionsAllowed: Set("REPLY", "PRODUCT_ACTION"), pluginsLoad: List("@elizaos/agent/tasks", "@elizaos/plugin-workflow"), productPlugin: NamedProductPlugin({ name: "product" }) }, false, NoWorkerNamed),
  ("registerNext", Set(), Set()), ("registerNext", Set(), Set()), ("registerNext", Set(), Set("/api/tasks")), ("registerNext", Set(), Set()),
  ("registerProduct", Set("PRODUCT_ACTION"), Set("/api/product")), "finishPlan",
  ("beginSwap", "@elizaos/plugin-workflow", Set())
)
```

### Between swaps a ready agent serves its whole allowlist

```quint
pure def alwaysReadyServesTheAllowlistBetweenSwaps(s: PluginPlan): bool =
  (s.phase == Ready and swapIdle(s.swap)) implies allowlistAdmitted(s)
```

### A change the host reaches restarts the agent; any other swaps exactly the plugins that reach it

The shell follows a saved file through the modules that import it, up to
the agent. When that walk reaches the agent host, core or a loaded reserved plugin,
the agent restarts; otherwise the loaded plugins it reaches are swapped, and
a file no loaded plugin reaches changes nothing.

```quint
type ChangeEffect = Unused | SwapPlugins({ names: Set[str] }) | RestartAgent
pure val hostReachedValues = Set(true, false)
pure val reachedPluginsValues = Set(Set(), Set("product"), Set("@elizaos/agent/tasks"), Set("product", "@elizaos/plugin-workflow"), Set("@elizaos/plugin-elsewhere"))
pure val loadedValues = Set(Set("product", "@elizaos/plugin-workflow", "@elizaos/agent/tasks"), Set("product"))
pure def changeEffect(hostReached: bool, reachedPlugins: Set[str], loaded: Set[str]): ChangeEffect = {
  val reachedLoaded = reachedPlugins.intersect(loaded)
  if (hostReached or reachedLoaded.exists(n => reserved(n))) RestartAgent
  else if (reachedLoaded.size() == 0) Unused
  else SwapPlugins({ names: reachedLoaded })
}
pure def restartsAgent(e: ChangeEffect): bool = match e { | RestartAgent => true | _ => false }
pure def swapsExactly(e: ChangeEffect, expected: Set[str]): bool = match e {
  | SwapPlugins(w) => w.names.subseteq(expected) and expected.subseteq(w.names) and expected.size() > 0
  | Unused => expected.size() == 0
  | RestartAgent => false
}
pure def lawAChangeTheHostReachesRestartsTheAgent(hostReached: bool, reachedPlugins: Set[str], loaded: Set[str]): bool =
  (hostReached or reachedPlugins.intersect(loaded).exists(n => reserved(n))) iff restartsAgent(changeEffect(hostReached, reachedPlugins, loaded))
pure def lawAnyOtherChangeSwapsExactlyThePluginsItReaches(hostReached: bool, reachedPlugins: Set[str], loaded: Set[str]): bool =
  not(restartsAgent(changeEffect(hostReached, reachedPlugins, loaded))) implies swapsExactly(changeEffect(hostReached, reachedPlugins, loaded), reachedPlugins.intersect(loaded))
```
