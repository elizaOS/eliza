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
on a plugin that the serving agent loaded.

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
  { ...c, link: Serving({ instance: instance, epoch: epoch, plugins: plugins }), failures: 0, log: logged(c.log, AgentUp({ instance: instance, epoch: epoch, plugins: plugins })) }
pure def canSwapDone(c: Console, name: str): bool = isServing(c.link)
pure def swapDone(c: Console, name: str, verdict: P::SwapOutcome, ms: int, handles: int): Console =
  { ...c, log: logged(c.log, SwapDone({ name: name, outcome: verdict, ms: ms, handles: handles })) }
pure def canNotLoaded(c: Console, name: str): bool = isServing(c.link)
pure def notLoaded(c: Console, name: str, cause: LoadFailure): Console =
  { ...c, log: logged(c.log, NotLoaded({ name: name, cause: cause })) }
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

### The dev agent never loads a plugin that writes files

The console swaps the code it watches, so the agent it runs loads no plugin
that can write files: no write the agent makes, by a prompt or a tool, ever
reaches the swap.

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
