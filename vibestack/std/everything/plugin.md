# Everything Plugin

The contract surface of an `everything.dev` plugin, as a kind that ships with
the tools. A spec declares each oRPC procedure (`EveryEndpoint`) and UI mount
(`EveryMount`) as an instance, imported with
`import plugin.* from "./everything/plugin"`, and gen checks every instance
against the rules below before generating anything (SPEC.md, "Kinds and
instances").

## Plugin surface

### An endpoint and UI mount declare their authorization policy and target machine

`procedure` names the oRPC procedure path, `does` names the machine step it
drives (empty for read-only queries), and `auth` states the Better Auth policy
required to call it. `EveryMount` binds a UI route to a plugin and its machine.

```quint
import machine.* from "../machine"

type AuthPolicy = Public | Authenticated | Role(str) | OrgRole(str)
type EveryEndpoint = { procedure: str, does: str, auth: AuthPolicy, machine: MachineRef }
type EveryMount = { route: str, plugin: str, auth: AuthPolicy, machine: MachineRef }
```

### Every mutating endpoint drives a step of its machine

Read-only queries leave `does` empty; any non-empty `does` must name an existing
step of `machine`.

```quint
pure def wfEndpointDrives(e: EveryEndpoint): Set[str] =
  if (e.does == "") Set()
  else if (e.machine.steps.contains(e.does)) Set()
  else Set(e.does)
```

### An endpoint's authorization policy admits the step it drives

`Public` requires either a senderless machine or an `"Anonymous"` admission on
`does`. `Authenticated` requires either a senderless machine or at least one
non-`"Anonymous"` admitted sender. `Role(r)` and `OrgRole(r)` require `r` to be
admitted on `does`.

```quint
pure def wfEndpointAuthAdmitted(e: EveryEndpoint): Set[(str, str)] =
  if (e.does == "") Set()
  else match e.auth {
    | Public =>
      if (e.machine.senders.size() == 0 or e.machine.admits.contains((e.does, "Anonymous"))) Set()
      else Set((e.does, "Public"))
    | Authenticated =>
      if (e.machine.senders.size() == 0 or e.machine.senders.exists(s => s != "Anonymous" and e.machine.admits.contains((e.does, s)))) Set()
      else Set((e.does, "Authenticated"))
    | Role(r) =>
      if (e.machine.admits.contains((e.does, r))) Set()
      else Set((e.does, r))
    | OrgRole(r) =>
      if (e.machine.admits.contains((e.does, r))) Set()
      else Set((e.does, r))
  }
```

### No two endpoints share a procedure path

```quint
pure def wfAllProceduresDistinct(es: List[EveryEndpoint]): Set[str] =
  es.indices().filter(i => es.indices().exists(j => i != j and es.nth(i).procedure == es.nth(j).procedure)).map(i => es.nth(i).procedure)
```

### No two UI mounts share a route

```quint
pure def wfAllRoutesDistinct(ms: List[EveryMount]): Set[str] =
  ms.indices().filter(i => ms.indices().exists(j => i != j and ms.nth(i).route == ms.nth(j).route)).map(i => ms.nth(i).route)
```
