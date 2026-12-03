# Endpoint

A route of an application's HTTP interface, as a kind that ships with the
tools. A spec declares each route that drives its machine as an instance,
imported with `import endpoint.* from "./kinds/endpoint"`, and gen checks every
instance against the rules below before it generates anything (SPEC.md,
"Kinds and instances").

## An endpoint

### An endpoint is a method and a path that drives one step as one sender

`does` names the step the route sends and `as` who sends it. A route that only
reads drives no step and has no sender: both are empty. So is the sender of a
route whose machine names none.

```quint
import machine.* from "../machine"
type Method = Get | Post
type Endpoint = { method: Method, path: str, does: str, as: str, machine: MachineRef }
```

### A POST drives a step of its machine, and a GET drives none

```quint
pure def wfDrives(e: Endpoint): Set[str] =
  if (e.method == Get) (if (e.does == "") Set() else Set(e.does))
  else (if (e.machine.steps.contains(e.does)) Set() else Set(e.does))
```

### An endpoint's sender is one its step's guard admits, or none where its machine names no sender

```quint
pure def wfSenderAdmitted(e: Endpoint): Set[(str, str)] =
  if (e.method == Get) Set()
  else if (e.machine.senders.size() == 0) (if (e.as == "") Set() else Set((e.does, e.as)))
  else if (e.machine.admits.contains((e.does, e.as))) Set()
  else Set((e.does, e.as))
```

### No two endpoints of the project share a method and a path

```quint
pure def wfAllDistinct(es: List[Endpoint]): Set[str] =
  es.indices().filter(i => es.indices().exists(j => i != j and es.nth(i).method == es.nth(j).method and es.nth(i).path == es.nth(j).path)).map(i => es.nth(i).path)
```
