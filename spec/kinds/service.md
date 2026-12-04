# Service

A service a package's runtime offers under a key, as a kind. The spec that
holds an instance owns the key and the machine the service runs. Another
package reaches the service only through the calls the instance lists, with
`serviceOf` or `loadService` of `packages/core/src/kinds/service.vibe`
(SPEC.md, "Kinds and instances").

## A service

### A service is a key, whether several classes may hold it, the calls another package may make, and the machine it runs

`drives` maps each call that changes state to the step of the machine it
performs. `reads` names the calls that perform no step and change nothing:
gen checks that none of them is a step, and that the rest change nothing is
the spec's word, read in review. A call left out is the owner's alone.

```quint
import machine.* from "../machine"
type Service = { key: str, allowsMultiple: bool, drives: str -> str, reads: Set[str], machine: MachineRef }
pure def serviceCalls(x: Service): Set[str] = x.drives.keys().union(x.reads)
```

### A service names its key

```quint
pure def wfServiceKeyNamed(x: Service): Set[str] = if (x.key == "") Set("key") else Set()
```

### A service runs a machine of the spec that declares it

```quint
pure def wfServiceOnAMachine(x: Service): Set[str] = if (x.machine.steps.size() > 0) Set() else Set(x.key)
```

### A call that changes state drives a step of that machine

```quint
pure def wfServiceDrivesSteps(x: Service): Set[str] = x.drives.keys().map(c => x.drives.get(c)).exclude(x.machine.steps)
```

### A call that reads is no step of that machine

```quint
pure def wfServiceReadsNoStep(x: Service): Set[str] = x.reads.intersect(x.machine.steps)
```

### A call is named, and either drives or reads

```quint
pure def wfServiceCallsDistinct(x: Service): Set[str] = x.drives.keys().intersect(x.reads).union(serviceCalls(x).filter(c => c == ""))
```

### Every key is declared by one service of the project

Two packages that declared one key would each believe they own the service
registered under it, and a consumer could not tell whose calls it reaches.

```quint
pure def wfAllServiceKeyOwned(xs: List[Service]): Set[str] =
  xs.foldl(Set(), (s, x) => s.union(Set(x.key))).filter(k => xs.select(x => x.key == k).length() > 1)
```

### Another package may make these calls and no others

```quint
pure def derivedCalls(x: Service): Set[str] = serviceCalls(x)
```
