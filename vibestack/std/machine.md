# Machine

What a state machine is to a kind: its name, its steps and who may send each.
A kind's rules read it, an instance names it as `reflected`, and gen writes
that value for each spec from the spec's own transitions and guards
(SPEC.md, "Kinds and instances").

## A machine, as a kind sees it

### A machine is its steps, its senders and who each step's guard can admit

`spec` is the name of the spec's module. `steps` has one name for each
transition, and `senders` one for each variant of the sender type. `admits`
pairs a step with each sender that its guard's conditions on the sender alone
do not refuse. A spec whose transitions take no sender, or one that is not a
plain sum, has no senders and admits no pair.

```quint
type MachineRef = { spec: str, steps: Set[str], senders: Set[str], admits: Set[(str, str)] }
```

### What an instance does is a step of its machine, or something the spec does not model

`Step` names a transition. `Unmodeled` says why there is none: a debt the
spec owes, which a rule can list and a program must file as one.

```quint
type Binding = Step(str) | Unmodeled(str)
```
