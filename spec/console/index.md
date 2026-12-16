# Developer console

`@repo/console` is the private tool `pnpm dev` starts beside Studio: a Vite
server that runs one agent from `apps/console/launch.json` in a child
process, swaps a plugin inside it when its code is saved
([plugin plan](../agent/plugins/profile.md#story-swap-a-listed-plugins-code-while-the-agent-runs)),
restarts it when the host's code is saved, and serves a page that shows the
agent's link and what each change did. It is never published or deployed.

## Story: See each saved change reach my running agent

> As a developer of a plugin, I want a page beside my editor that shows the
> agent I am running and what each save did to it, so that I know whether my
> change is live, refused or waiting on a restart, without reading logs.

### The log keeps the newest 50 reports

Each report from the agent goes first in the log; the oldest beyond 50 is
dropped. A report holds only names, enumerations and numbers, never text the
agent or a plugin wrote. When the agent comes up, the console shows it as
serving, with its instance, epoch and plugins, and its count of exits in a
row goes back to zero. The console takes a report of a swap, or of a plugin
that did not load, only while the agent is serving. The page can focus only
on a plugin that the serving agent loaded. When a new agent starts serving,
the page clears a selection for a plugin it did not load.

```quint
import profile as P from "../agent/plugins/profile"
import launch as L from "../agent/host/launch"
type LoadFailure = ImportFailed | NotAPlugin | Renamed | AdapterOwned
type RestartCause = HostChanged | AdapterChanged | AgentCrashed
type DevReport = AgentUp({ instance: str, epoch: int, plugins: List[str] })
  | SwapDone({ name: str, outcome: P::SwapOutcome, ms: int, handles: int })
  | NotLoaded({ name: str, cause: LoadFailure })
  | AgentRestarting({ cause: RestartCause })
  | AgentExited({ code: int })
type AgentLink = Connecting | Serving({ instance: str, epoch: int, plugins: List[str] }) | Restarting({ cause: RestartCause }) | Down({ code: int })
type Console = { link: AgentLink, log: List[DevReport], failures: int, focus: str }
pure val initial: Console = { link: Connecting, log: List(), failures: 0, focus: "" }
pure val logLimit = 50
pure def logged(log: List[DevReport], r: DevReport): List[DevReport] =
  List(r).concat(log).foldl(List(), (kept, x) => if (kept.length() < logLimit) kept.append(x) else kept)
pure val instanceValues = Set("i1", "i2")
pure val epochValues = Set(1, 2)
pure val pluginsValues = Set(List(), List("product-fixture"))
pure val nameValues = Set("product-fixture", "other")
pure val verdictValues = Set(P::Swapped({ name: "product-fixture", generation: 2 }), P::Restored({ name: "product-fixture", cause: P::RouteClaimed }), P::Unregistered({ name: "product-fixture" }))
pure val msValues = Set(12)
pure val handlesValues = Set(40)
pure val codeValues = Set(1, 2)
pure def isServing(l: AgentLink): bool = match l { | Serving(s) => true | _ => false }
pure def isDown(l: AgentLink): bool = match l { | Down(d) => true | _ => false }
pure def isRestarting(l: AgentLink): bool = match l { | Restarting(r) => true | _ => false }
pure def servedPlugins(l: AgentLink): List[str] = match l { | Serving(s) => s.plugins | _ => List() }
pure def agentUp(c: Console, instance: str, epoch: int, plugins: List[str]): Console =
  {
    link: Serving({ instance: instance, epoch: epoch, plugins: plugins }),
    failures: 0, log: logged(c.log, AgentUp({ instance: instance, epoch: epoch, plugins: plugins })),
    focus: if (plugins.includes(c.focus)) c.focus else ""
  }
pure def canSwapDone(c: Console, name: str): bool = isServing(c.link)
pure def swapDone(c: Console, name: str, verdict: P::SwapOutcome, ms: int, handles: int): Console =
  { ...c, log: logged(c.log, SwapDone({ name: name, outcome: verdict, ms: ms, handles: handles })) }
pure def canNotLoaded(c: Console, name: str): bool = isServing(c.link)
pure def notLoaded(c: Console, name: str, loadCause: LoadFailure): Console =
  { ...c, log: logged(c.log, NotLoaded({ name: name, cause: loadCause })) }
pure def canFocusOn(c: Console, name: str): bool = servedPlugins(c.link).includes(name)
pure def focusOn(c: Console, name: str): Console = { ...c, focus: name }
pure def alwaysTheLogKeepsAtMostFifty(c: Console): bool = c.log.length() <= logLimit
pure def sometimesASwapIsLogged(c: Console): bool = c.log.some(r => match r { | SwapDone(d) => true | _ => false })
```

### Restarting leads to Serving or Down

A save the host reaches, or a plugin the agent cannot swap because it owns
the database adapter, restarts the agent; so does a crash. The console
spawns the agent again, after a pause that doubles with each exit in a row,
and stops after five exits in a row without the agent coming up: an agent
that is not down has fewer than five exits in a row behind it. A later save
restarts it again. The pause never shrinks as exits add up.

```quint
pure val restartLimit = 5
pure def respawnDelay(failures: int): int = if (failures <= 0) 0 else List(0, 250, 500, 1000, 2000, 4000).nthOr(failures, 4000)
pure def canRestartAgent(c: Console, cause: RestartCause): bool = not(isRestarting(c.link))
pure def restartAgent(c: Console, cause: RestartCause): Console =
  { ...c, link: Restarting({ cause: cause }), failures: if (isDown(c.link)) 0 else c.failures, log: logged(c.log, AgentRestarting({ cause: cause })) }
pure def canAgentExited(c: Console, code: int): bool = not(isDown(c.link))
pure def agentExited(c: Console, code: int): Console = {
  val failures = c.failures + 1
  { ...c, failures: failures, link: if (failures >= restartLimit) Down({ code: code }) else Restarting({ cause: AgentCrashed }), log: logged(c.log, AgentExited({ code: code })) }
}
pure val fair_agentUp = "weak"
pure def leadsToServingOrDown(c: Console, later: Console): bool = isRestarting(c.link) implies (isServing(later.link) or isDown(later.link))
pure def alwaysFailuresStayWithinTheLimit(c: Console): bool = c.failures >= 0 and c.failures <= restartLimit
pure def alwaysServingHasNoFailures(c: Console): bool = isServing(c.link) implies c.failures == 0
pure def alwaysDownOnlyAfterTheLimit(c: Console): bool = isDown(c.link) implies c.failures == restartLimit
pure def alwaysBelowTheLimitUntilDown(c: Console): bool = not(isDown(c.link)) implies c.failures < restartLimit
pure val failuresValues = Set(0, 1, 4, 5, 9)
pure def lawThePauseNeverShrinks(failures: int): bool = respawnDelay(failures + 1) >= respawnDelay(failures)
pure def sometimesDown(c: Console): bool = isDown(c.link)
pure val eval_witness_sometimesDown = (("agentExited", 1), ("agentExited", 1), ("agentExited", 1), ("agentExited", 1), ("agentExited", 1))
```

### Opening or reconnecting a tab shows the server's current link and recent reports

A tab receives the current link, consecutive failed starts and the newest
50 reports together when it connects. It replaces its previous copy, so
reconnecting adds no duplicate report. It keeps its selected plugin when
that plugin is still served. Subsequent reports continue from the state
the server sent.

```quint
type ServerSnapshot = { link: AgentLink, failures: int, log: List[DevReport] }
pure def serverSnapshot(c: Console): ServerSnapshot = { link: c.link, failures: c.failures, log: c.log }
pure val snapshotValues = Set(
  serverSnapshot(initial), { link: Serving({ instance: "i1", epoch: 1, plugins: List("product-fixture") }), failures: 0, log: List() },
  { link: Restarting({ cause: AgentCrashed }), failures: 2, log: List(AgentExited({ code: 1 })) },
  { link: Down({ code: 1 }), failures: 5, log: List(AgentExited({ code: 1 })) },
  { link: Down({ code: 1 }), failures: 1, log: List() })
pure def canSynchronize(c: Console, snapshot: ServerSnapshot): bool =
  snapshot.log.length() <= logLimit and snapshot.failures >= 0 and snapshot.failures <= restartLimit
  and ((snapshot.failures == restartLimit) iff isDown(snapshot.link))
  and ((isServing(snapshot.link) or snapshot.link == Connecting) implies snapshot.failures == 0)
pure def synchronize(c: Console, snapshot: ServerSnapshot): Console = {
  link: snapshot.link, failures: snapshot.failures, log: snapshot.log,
  focus: if (servedPlugins(snapshot.link).includes(c.focus)) c.focus else ""
}
pure def lawARepeatedSnapshotChangesNothing(c: Console, snapshot: ServerSnapshot): bool =
  canSynchronize(c, snapshot) implies
    (serverSnapshot(synchronize(c, snapshot)) == snapshot and synchronize(synchronize(c, snapshot), snapshot) == synchronize(c, snapshot))
```

### The console excludes its listed file-writing agent tools from a launch

Before starting the dev agent, the console checks both its load list and its
product plugin. A launch that names the coding tools, terminal, Files, native
filesystem, agent orchestrator or computer-use plugin is refused. A developer’s
own plugins run as project code in the agent process.

```quint
pure val agentWritablePlugins = Set("@elizaos/plugin-coding-tools", "@elizaos/plugin-pty", "@elizaos/plugin-files", "@elizaos/plugin-native-filesystem", "@elizaos/plugin-agent-orchestrator", "@elizaos/plugin-computeruse")
pure def devLoadAdmitted(load: List[str]): bool = load.every(n => not(agentWritablePlugins.contains(n)))
pure val loadValues = Set(List(), List("product-fixture"), List("@elizaos/plugin-coding-tools"), List("product-fixture", "@elizaos/plugin-pty"))
pure def lawNoWatchedPluginIsWritableByTheAgent(load: List[str]): bool =
  devLoadAdmitted(load) implies load.every(n => not(agentWritablePlugins.contains(n)))
```

## Story: Reach my running agent only from my own console

> As a developer, I want only my console's page to reach the agent it runs,
> so that no other page, port or machine can act as the agent's owner
> through it.

### The proxy adds the bearer only for a same-origin caller holding the console session

The page reaches the agent under `/agent/`, and the console adds the launch
token as the bearer. It does so only when the browser says the request is
same-origin, a write also names the console's exact origin, the `Host` is a
loopback name, the peer is a loopback address and the request carries the
session cookie the console set when it served the page. Every other request
is refused, and no answer under `/agent/` lets another origin read it.

```quint
type FetchSite = SameOrigin | SameSite | CrossSite | NoFetchMetadata
type ProxyCall = { site: FetchSite, write: bool, originMatches: bool, loopbackHost: bool, loopbackPeer: bool, session: bool }
pure def bearerAdded(call: ProxyCall): bool =
  call.site == SameOrigin and (not(call.write) or call.originMatches) and call.loopbackHost and call.loopbackPeer and call.session
pure val callValues = Set(
  { site: SameOrigin, write: false, originMatches: false, loopbackHost: true, loopbackPeer: true, session: true },
  { site: SameOrigin, write: true, originMatches: false, loopbackHost: true, loopbackPeer: true, session: true },
  { site: SameSite, write: false, originMatches: false, loopbackHost: true, loopbackPeer: true, session: true },
  { site: NoFetchMetadata, write: false, originMatches: false, loopbackHost: true, loopbackPeer: true, session: false },
  { site: SameOrigin, write: false, originMatches: true, loopbackHost: false, loopbackPeer: true, session: true },
  { site: SameOrigin, write: false, originMatches: true, loopbackHost: true, loopbackPeer: false, session: true },
  { site: SameOrigin, write: false, originMatches: true, loopbackHost: true, loopbackPeer: true, session: false })
pure def lawOnlyTheConsoleGetsTheBearer(call: ProxyCall): bool =
  bearerAdded(call) implies (call.site == SameOrigin and call.session and call.loopbackHost and call.loopbackPeer)
pure def lawAWriteNamesTheConsole(call: ProxyCall): bool = (bearerAdded(call) and call.write) implies call.originMatches
```

### The launch token leaves the console server only in the launch frame and the proxied bearer

The console mints the token in memory for each agent it spawns and writes it
only in the launch frame on the agent's standard input; it is never in a
file, an argument, the environment, a report or a page. The proxy lets it out
whole only to the `Authorization` header of the request it forwards to the
agent, through `declassifyToAuthorization`.

```quint
pure def declassifyToAuthorization(t: L::SecretLaunchToken): str = t
```
