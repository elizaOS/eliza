# Agent

What an action of the agent must get right about the machine it drives, as a
kind the specs of the agent's plugins declare their actions with. An instance
is checked against the rules below before anything of its spec is generated,
and `defineAction` of `packages/core/src/kinds/action.vibe` turns it into the
action the runtime offers (SPEC.md, "Kinds and instances").

## An action

### An action is offered in contexts to callers of a least role, and does what its effects name

`contexts` are the first-party contexts it is offered in, and `ownContexts`
the ids of contexts its plugin defines beside them, such as `slack`. `role`
is the least role the runtime's gate lets through. `via` names, for each
role a gate can name, the sender of the machine a caller of that role acts as;
it is empty where the machine names no sender. Each effect names the input
variant that performs it (`on`), the resource it acts on, the step of the
machine it drives or why the spec does not model it, and how far it is
committed once it is filed. An action may ask its caller before it acts,
as a confirmation does; asking performs none of its effects and files
nothing. A spec that imports the kind with `.*` names
roles, contexts and bindings as the kind does: `Z::Owner`, `C::Code`,
`Step("stop")`.

```quint
import machine.* from "../machine"
import roles as Z from "../core/roles"
import contexts as C from "../core/contexts"
export machine.*
export core__roles as Z
export core__contexts as C
type Commit = Durable | ProviderAccepted
type ActionEffect = { name: str, on: str, resource: str, binding: Binding, commit: Commit }
type Action = { name: str, contexts: Set[C::Context], ownContexts: Set[str], role: Z::Role, via: Z::Role -> str, machine: MachineRef, effects: List[ActionEffect] }
pure def stepsOf(a: Action): Set[str] = a.effects.foldl(Set(), (acc, e) => match e.binding { | Step(t) => acc.union(Set(t)) | Unmodeled(_) => acc })
pure def gatedThrough(a: Action): Set[Z::Role] = Z::gateRoles.filter(r => Z::rank(r) >= Z::rank(a.role) and a.via.keys().contains(r))
pure def admittedFor(a: Action, r: Z::Role): Set[str] = stepsOf(a).filter(t => a.machine.admits.contains((t, a.via.get(r))))
```

### An action is offered in at least one context

```quint
pure def wfActionHasContext(a: Action): Set[str] = if (a.contexts.size() + a.ownContexts.size() > 0) Set() else Set(a.name)
```

### Each context of an action's plugin is named

```quint
pure def wfActionOwnContextsNamed(a: Action): Set[str] = if (a.ownContexts.contains("")) Set(a.name) else Set()
```

### An action's least role is one a gate can name

```quint
pure def wfActionRoleGated(a: Action): Set[Z::Role] = if (Z::gateRoles.contains(a.role)) Set() else Set(a.role)
```

### A caller of each gate role acts as a sender of the machine, and as none where the machine names none

```quint
pure def wfActionViaIntoMachine(a: Action): Set[Z::Role] =
  if (a.machine.senders.size() == 0) a.via.keys()
  else Z::gateRoles.filter(r => not(a.via.keys().contains(r)) or not(a.machine.senders.contains(a.via.get(r))))
```

### Each effect drives a step of the machine, or says why the spec does not model it

```quint
pure def wfActionEffectsBound(a: Action): Set[str] = a.effects.foldl(Set(), (acc, e) => match e.binding {
  | Step(t) => if (a.machine.steps.contains(t)) acc else acc.union(Set(t))
  | Unmodeled(why) => if (why == "") acc.union(Set(e.name)) else acc
})
```

### Every role the gate lets through is admitted by each step the action drives

```quint
pure def wfActionRoleAdmitted(a: Action): Set[(Z::Role, str)] =
  if (a.machine.senders.size() == 0) Set()
  else gatedThrough(a).map(r => stepsOf(a).exclude(admittedFor(a, r)).map(t => (r, t))).flatten()
```

### When an action drives a sender-aware step, at least one step refuses each role below the gate

For an action with no modeled steps, or for a machine with no named senders,
the runtime gate alone supplies the minimum role.

```quint
pure def wfActionRoleTight(a: Action): Set[Z::Role] =
  if (a.machine.senders.size() == 0 or stepsOf(a).size() == 0) Set()
  else Z::gateRoles.filter(r => Z::rank(r) < Z::rank(a.role) and a.via.keys().contains(r) and admittedFor(a, r) == stepsOf(a))
```

### No two effects of an action share a name

```quint
pure def wfActionEffectNamesUnique(a: Action): Set[str] =
  a.effects.indices().filter(i => a.effects.indices().exists(j => i != j and a.effects[i].name == a.effects[j].name)).map(i => a.effects[i].name)
```

### No two actions of the agent share a name

```quint
pure def wfAllActionNamesUnique(xs: List[Action]): Set[str] =
  xs.indices().filter(i => xs.indices().exists(j => i != j and xs[i].name == xs[j].name)).map(i => xs[i].name)
```

### A caller the gate lets through acts as one of the senders the action derives

```quint
pure def derivedActsAs(a: Action): Set[str] = gatedThrough(a).map(r => a.via.get(r))
```
