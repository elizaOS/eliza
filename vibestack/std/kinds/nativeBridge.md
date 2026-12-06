# Native bridge

A call across a native bridge from an application's UI or shell to a host
platform plugin, as a kind that ships with the tools. A spec declares each
bridge method as an instance, imported with
`import nativeBridge.* from "./kinds/nativeBridge"`, and gen checks every
instance against the rules below before it generates anything (SPEC.md,
"Kinds and instances").

## A native call

### A native call names a plugin method, the step and sender it drives, and its platforms and permissions

`plugin` and `method` identify the bridge entry point. `does` names the step the
call sends and `as` who sends it; a read-only device query drives no step and
has no sender, both empty. `platforms` lists where the call is available, and
`permissions` lists the host capabilities it requires.

```quint
import machine.* from "../machine"
type Platform = Ios | Android | Desktop | Web
type Permission = Camera | Location | Biometrics | Push | Filesystem | Keychain | Network | None
type NativeCall = {
  plugin: str,
  method: str,
  does: str,
  as: str,
  platforms: Set[Platform],
  permissions: Set[Permission],
  machine: MachineRef
}
```

### A native call with a non-empty step drives a step of its machine

```quint
pure def wfDrives(c: NativeCall): Set[str] =
  if (c.does == "") Set()
  else if (c.machine.steps.contains(c.does)) Set()
  else Set(c.does)
```

### A native call's sender is admitted by its step's guard, or empty where it drives no step or its machine names no sender

```quint
pure def wfSenderAdmitted(c: NativeCall): Set[(str, str)] =
  if (c.does == "") (if (c.as == "") Set() else Set((c.does, c.as)))
  else if (c.machine.senders.size() == 0) (if (c.as == "") Set() else Set((c.does, c.as)))
  else if (c.machine.admits.contains((c.does, c.as))) Set()
  else Set((c.does, c.as))
```

### Every native call targets at least one platform

```quint
pure def wfPlatformsNonEmpty(c: NativeCall): Set[(str, str)] =
  if (c.platforms.size() > 0) Set()
  else Set((c.plugin, c.method))
```

### No two native calls of the project share a plugin and a method

```quint
pure def wfAllDistinct(cs: List[NativeCall]): Set[(str, str)] =
  cs.indices()
    .filter(i => cs.indices().exists(j => i != j and cs.nth(i).plugin == cs.nth(j).plugin and cs.nth(i).method == cs.nth(j).method))
    .map(i => (cs.nth(i).plugin, cs.nth(i).method))
```
