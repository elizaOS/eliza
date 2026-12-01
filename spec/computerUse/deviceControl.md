# Device control

How the agent observes and acts inside another app on the owner's phone
without bypassing the owner's consent or the screen's security. The device's
native executor reports what is in the foreground and carries out one
operation at a time; the agent asks for operations; the owner grants a
bounded lease for one target app at a time and can stop everything at once.

An app is named by its package. The agent keeps the blocklist: packages that
grant permissions, install software, hold credentials or payments, or run the
system's own settings and shell are never leased, observed in detail or
acted on, and the host adds its own apps to the list. Protected screens (the
lock screen, a window that forbids capture, a private browsing tab and a
password or other sensitive view) withhold their content and refuse every
operation.

The operations are closed: launching a package, opening an HTTPS address,
reading the accessibility tree, capturing the screen, clicking, setting
text, scrolling, sending an allowed key, a tap, swipe or long press,
a global action, and discovering or executing an app function. Launching,
opening an address and discovering functions may run before the target is in
the foreground; every other operation binds the snapshot it was chosen from.

The executor takes an operation before it acts and checks the bound
snapshot and app itself when it acts, so once it has taken an operation only
its receipt, the stop switch or the loss of its tier ends it: the screen it
reports after acting, and a lease that runs out while it acts, do not.
Operation and lease ids keep rising across the agent's restarts, because the
executor and the owner's screen remember the ids they have seen.

## Story: Let my agent work inside an app I approved

> As the owner, I want to let my agent work inside an app like my browser for
> a bounded number of steps, and know it cannot act on locked, private or
> security screens, act on a screen that has changed, or keep going after I
> press Stop.

### The control state holds the native tier, the latest foreground snapshot, one bounded lease, at most one operation in flight, the app awaiting the owner's approval and the stop switch

The tier is what the device's native executor can do: nothing, act through
accessibility, or act with privileged access. A lease names one app, an
operation budget of at most 12 and the time it ends.

```quint
type Actor = Owner | Agent | Device
type TargetKind = AllowedApp | BlockedApp | NoTarget
type ScreenProtection = ScreenClear | ScreenLocked | SecureFlag | PrivateTab | SensitiveView
type LeaseStatus = LeaseInactive | LeaseActive | LeaseRevoked
type ControlTier = TierNone | TierAccessibility | TierPrivileged
type ControlOutcome = OutcomeDone | OutcomeRefused | OutcomePreempted
type ControlOp =
  OpLaunchPackage | OpOpenUrl | OpReadTree | OpCaptureScreen
  | OpClick | OpSetText | OpScroll | OpKeyEvent | OpGesture | OpGlobalAction
  | OpFunctionsDiscover | OpFunctionExecute

type Snapshot = { snapId: int, app: str, targetKind: TargetKind, protection: ScreenProtection }
type ControlLease = { leaseId: int, leasedApp: str, maxOps: int, usedOps: int, expiresAt: int, status: LeaseStatus }
type PendingOp = { pendingId: int, op: ControlOp, boundSnapId: int, boundApp: str, active: bool, started: bool }
type ControlEffect =
  | DispatchOp({ opId: int, op: ControlOp, snapId: int, opApp: str })
  | HaltBridge({ reason: str })
  | ClearOverlay

type ControlState = {
  tier: ControlTier,
  foreground: Snapshot,
  lease: ControlLease,
  pending: PendingOp,
  requested: str,
  lastResult: ControlOutcome,
  lastOpId: int,
  killed: bool,
}
type ControlMoved = { state: ControlState, out: List[ControlEffect] }

pure val maxLeaseOps = 12

pure val initial: ControlState = {
  tier: TierNone,
  foreground: { snapId: 0, app: "", targetKind: NoTarget, protection: ScreenClear },
  lease: { leaseId: 0, leasedApp: "", maxOps: 0, usedOps: 0, expiresAt: 0, status: LeaseInactive },
  pending: { pendingId: 0, op: OpReadTree, boundSnapId: 0, boundApp: "", active: false, started: false },
  requested: "",
  lastResult: OutcomeDone,
  lastOpId: 0,
  killed: false,
}

pure def screenProtected(p: ScreenProtection): bool = p != ScreenClear

pure def requiresSnapshot(op: ControlOp): bool =
  op != OpLaunchPackage and op != OpOpenUrl and op != OpFunctionsDiscover

pure def leaseUsable(l: ControlLease, app: str, now: int): bool =
  l.status == LeaseActive and l.leasedApp == app and l.usedOps < l.maxOps and now < l.expiresAt

pure val appValues = Set("", "org.example.browser", "org.example.mail")
pure val tierValues = Set(TierNone, TierAccessibility, TierPrivileged)
pure val snapIdValues = Set(0, 1, 2)
pure val leaseIdValues = Set(1, 2)
pure val opIdValues = Set(1, 2)
pure val maxOpsValues = Set(1, 2)
pure val nowValues = Set(1, 5)
pure val expiresAtValues = Set(4, 8)
pure val weight_setTier = 10
pure val weight_observe = 15
pure val weight_requestLease = 10
pure val weight_grantLease = 15
pure val weight_dispatch = 25
pure val weight_takeOp = 10
pure val weight_finish = 15
pure val weight_killSwitch = 10
```

### The device reports its native tier, and losing it revokes the active lease and halts the operation in flight

```quint
pure def canSetTier(c: ControlState, tier: ControlTier, by: Actor): bool =
  by == Device and tier != c.tier

pure def setTier(c: ControlState, tier: ControlTier, by: Actor): ControlMoved =
  if (tier == TierNone) {
    state: {
      ...c,
      tier: TierNone,
      lease: if (c.lease.status == LeaseActive) { ...c.lease, status: LeaseRevoked } else c.lease,
      pending: { ...c.pending, active: false },
      requested: "",
    },
    out: if (c.pending.active) List(HaltBridge({ reason: "tier_disabled" }), ClearOverlay) else List(ClearOverlay),
  } else {
    state: { ...c, tier: tier },
    out: List(),
  }
```

### Each observation advances the snapshot, preempts an operation the device has not taken when the screen turns protected, blocked or leaves the bound app, and a locked screen revokes the lease

A protected or blocked screen also drops the app awaiting approval, so the
owner is never asked to approve over such a screen.

```quint
pure def canObserve(c: ControlState, snapId: int, app: str, targetKind: TargetKind, protection: ScreenProtection, by: Actor): bool =
  by == Device and snapId > c.foreground.snapId and (app == "") == (targetKind == NoTarget)

pure def observe(c: ControlState, snapId: int, app: str, targetKind: TargetKind, protection: ScreenProtection, by: Actor): ControlMoved =
  val nextSnap: Snapshot = { snapId: snapId, app: app, targetKind: targetKind, protection: protection }
  val preempt = c.pending.active and not(c.pending.started) and (
    screenProtected(protection) or targetKind == BlockedApp
      or (requiresSnapshot(c.pending.op) and (app != c.pending.boundApp or targetKind != AllowedApp))
  )
  val revoke = protection == ScreenLocked and c.lease.status == LeaseActive
  {
    state: {
      ...c,
      foreground: nextSnap,
      lease: if (revoke) { ...c.lease, status: LeaseRevoked } else c.lease,
      pending: if (preempt) { ...c.pending, active: false } else c.pending,
      requested: if (screenProtected(protection) or targetKind == BlockedApp) "" else c.requested,
      lastResult: if (preempt) OutcomePreempted else c.lastResult,
    },
    out: if (preempt) List(HaltBridge({ reason: "screen_changed" })) else List(),
  }
```

### The agent asks the owner for a lease on an unblocked app it holds none for

The request is what the owner is shown to approve; it grants nothing.

```quint
pure def canRequestLease(c: ControlState, app: str, appBlocked: bool, by: Actor): bool =
  by == Agent and c.tier != TierNone and app != "" and not(appBlocked)
    and not(c.lease.status == LeaseActive and c.lease.leasedApp == app)
    and not(screenProtected(c.foreground.protection)) and c.foreground.targetKind != BlockedApp

pure def requestLease(c: ControlState, app: str, appBlocked: bool, by: Actor): ControlMoved =
  { state: { ...c, requested: app }, out: List() }
```

### Only the owner grants a bounded lease, for an unblocked app, while the screen is clear and unblocked, nothing is in flight and the device has a tier

Granting releases the stop switch and settles the request.

```quint
pure def canGrantLease(c: ControlState, leaseId: int, app: str, appBlocked: bool, maxOps: int, expiresAt: int, now: int, by: Actor): bool =
  by == Owner and c.tier != TierNone and leaseId > c.lease.leaseId and app != "" and not(appBlocked)
    and maxOps >= 1 and maxOps <= maxLeaseOps and expiresAt > now
    and not(c.pending.active) and c.foreground.targetKind != BlockedApp and not(screenProtected(c.foreground.protection))

pure def grantLease(c: ControlState, leaseId: int, app: str, appBlocked: bool, maxOps: int, expiresAt: int, now: int, by: Actor): ControlMoved =
  {
    state: {
      ...c,
      lease: { leaseId: leaseId, leasedApp: app, maxOps: maxOps, usedOps: 0, expiresAt: expiresAt, status: LeaseActive },
      requested: "",
      killed: false,
    },
    out: List(),
  }
```

### The agent dispatches one operation at a time, under a usable lease for its app, on a clear unblocked screen, never on a sensitive view, and binds every screen operation to the live snapshot

Launching an app, opening an HTTPS address or discovering app functions may
run before the target app is in the foreground, provided the current screen
is clear and unblocked; every other operation names the exact foreground app
and live snapshot it was chosen from, and an operation on a password or
other sensitive view is refused.

```quint
pure def canDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  by == Agent and c.tier != TierNone and not(c.killed) and not(c.pending.active)
    and opId > c.lastOpId and not(screenProtected(c.foreground.protection))
    and c.foreground.targetKind != BlockedApp and leaseUsable(c.lease, app, now)
    and not(targetSensitive)
    and (requiresSnapshot(op) implies (
      c.foreground.targetKind == AllowedApp and c.foreground.app == app
        and snapId > 0 and snapId == c.foreground.snapId
    ))

pure def dispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): ControlMoved =
  {
    state: {
      ...c,
      lease: { ...c.lease, usedOps: c.lease.usedOps + 1 },
      pending: { pendingId: opId, op: op, boundSnapId: snapId, boundApp: app, active: true, started: false },
      lastOpId: opId,
    },
    out: List(DispatchOp({ opId: opId, op: op, snapId: snapId, opApp: app })),
  }
```

### The device takes the operation in flight once, before it acts

```quint
pure def canTakeOp(c: ControlState, opId: int, by: Actor): bool =
  by == Device and c.pending.active and c.pending.pendingId == opId and not(c.pending.started)

pure def takeOp(c: ControlState, opId: int, by: Actor): ControlMoved =
  { state: { ...c, pending: { ...c.pending, started: true } }, out: List() }
```

### The device reports when the operation in flight ends, and an operation the owner's own touch preempted revokes the lease and engages the stop switch

```quint
pure def canFinish(c: ControlState, opId: int, verdict: ControlOutcome, by: Actor): bool =
  by == Device and c.pending.active and c.pending.pendingId == opId

pure def finish(c: ControlState, opId: int, verdict: ControlOutcome, by: Actor): ControlMoved =
  val preempted = verdict == OutcomePreempted
  {
    state: {
      ...c,
      lease: if (preempted and c.lease.status == LeaseActive) { ...c.lease, status: LeaseRevoked } else c.lease,
      pending: { ...c.pending, active: false },
      lastResult: verdict,
      killed: if (preempted) true else c.killed,
    },
    out: if (preempted) List(HaltBridge({ reason: "preempted" })) else List(),
  }
```

### A lease whose time is up is revoked and halts an operation the device has not taken

```quint
pure def canExpireLease(c: ControlState, now: int): bool =
  c.lease.status == LeaseActive and now >= c.lease.expiresAt

pure def expireLease(c: ControlState, now: int): ControlMoved =
  {
    state: {
      ...c,
      lease: { ...c.lease, status: LeaseRevoked },
      pending: if (c.pending.started) c.pending else { ...c.pending, active: false },
    },
    out: if (c.pending.active and not(c.pending.started)) List(HaltBridge({ reason: "lease_expired" })) else List(),
  }
```

### The stop switch, pressed by the owner or raised by the device, revokes the lease, drops the operation in flight and the pending request, and halts the executor and the overlay

```quint
pure def canKillSwitch(c: ControlState, by: Actor): bool =
  (by == Owner or by == Device) and (c.lease.status == LeaseActive or c.pending.active or not(c.killed))

pure def killSwitch(c: ControlState, by: Actor): ControlMoved =
  {
    state: {
      ...c,
      lease: if (c.lease.status == LeaseActive) { ...c.lease, status: LeaseRevoked } else c.lease,
      pending: { ...c.pending, active: false },
      requested: "",
      killed: true,
    },
    out: List(HaltBridge({ reason: "kill_switch" }), ClearOverlay),
  }
```

## Story: Hold my agent to these limits in every state

> As the owner, I want it guaranteed that no operation runs on a protected or
> blocked screen, on a stale snapshot, past its lease or after I press Stop.

### No operation waits for the device on a protected screen, and none is in flight while stopped or without a native tier

```quint
pure def alwaysNoActionOnProtectedScreen(c: ControlState): bool =
  c.pending.active implies (
    not(c.killed) and c.tier != TierNone
      and (c.pending.started or not(screenProtected(c.foreground.protection)))
  )
```

### No operation waits for the device over a blocked app, and a screen operation waits only over an allowed foreground app

```quint
pure def alwaysBlockedPackagesProtected(c: ControlState): bool =
  (c.pending.active and not(c.pending.started)) implies (
    c.foreground.targetKind != BlockedApp
      and (requiresSnapshot(c.pending.op) implies c.foreground.targetKind == AllowedApp)
  )
```

### A screen operation in flight names a positive snapshot no newer than the current one, and the foreground app until the device takes it

```quint
pure def alwaysNoStaleSnapshotActuation(c: ControlState): bool =
  (c.pending.active and requiresSnapshot(c.pending.op)) implies (
    c.pending.boundSnapId > 0
      and c.pending.boundSnapId <= c.foreground.snapId
      and (not(c.pending.started) implies c.pending.boundApp == c.foreground.app)
  )
```

### Every lease stays within its budget, and the operation in flight belongs to its lease, which stays active until the device takes the operation

```quint
pure def alwaysLeaseBounded(c: ControlState): bool =
  c.foreground.snapId >= 0 and c.lease.leaseId >= 0 and c.lastOpId >= 0
    and c.lease.maxOps >= 0 and c.lease.maxOps <= maxLeaseOps
    and c.lease.usedOps >= 0 and c.lease.usedOps <= c.lease.maxOps
    and (c.pending.active implies (
      (c.pending.started or c.lease.status == LeaseActive)
        and c.lease.leasedApp == c.pending.boundApp and c.lease.usedOps > 0
    ))
```

### The stop switch halts at once, and every dispatched operation honors the live snapshot, the lease and the screen's safety

```quint
pure def stepKillSwitchHaltsImmediately(before: ControlState, via: str, after: ControlState, out: List[ControlEffect]): bool =
  (via == "killSwitch" implies (
    after.killed and not(after.pending.active) and after.lease.status != LeaseActive
      and out.some(e => match e { | HaltBridge(_) => true | _ => false })
  ))
    and out.every(e => match e {
      | DispatchOp(d) =>
        via == "dispatch"
          and not(screenProtected(before.foreground.protection))
          and before.foreground.targetKind != BlockedApp
          and before.lease.status == LeaseActive
          and before.lease.usedOps < before.lease.maxOps
          and d.opApp == before.lease.leasedApp
          and (requiresSnapshot(d.op) implies (
            before.foreground.targetKind == AllowedApp
              and d.opApp == before.foreground.app
              and d.snapId == before.foreground.snapId
          ))
      | _ => true
    })
```

### Protected screens, blocked apps, sensitive views, stale snapshots, spent leases and the stop switch always refuse dispatch

```quint
pure def lawProtectedScreenRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  screenProtected(c.foreground.protection) implies not(canDispatch(c, opId, op, snapId, app, targetSensitive, now, by))

pure def lawBlockedAppRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  c.foreground.targetKind == BlockedApp implies not(canDispatch(c, opId, op, snapId, app, targetSensitive, now, by))

pure def lawSensitiveViewRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, now: int, by: Actor): bool =
  not(canDispatch(c, opId, op, snapId, app, true, now, by))

pure def lawStaleSnapshotRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  (requiresSnapshot(op) and snapId != c.foreground.snapId) implies not(canDispatch(c, opId, op, snapId, app, targetSensitive, now, by))

pure def lawExhaustedLeaseRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  (c.lease.usedOps >= c.lease.maxOps or now >= c.lease.expiresAt) implies not(canDispatch(c, opId, op, snapId, app, targetSensitive, now, by))

pure def lawKilledStateRefusesDispatch(c: ControlState, opId: int, op: ControlOp, snapId: int, app: str, targetSensitive: bool, now: int, by: Actor): bool =
  c.killed implies not(canDispatch(c, opId, op, snapId, app, targetSensitive, now, by))
```

### The agent can click in an approved app, launch an app before it is in the foreground, ask for a lease, spend a lease, keep an operation the device took after its lease ran out, and be stopped

```quint
pure def sometimesOpDispatched(c: ControlState): bool =
  c.pending.active and c.pending.op == OpClick

pure def sometimesLaunchBeforeForeground(c: ControlState): bool =
  c.pending.active and c.pending.op == OpLaunchPackage and c.foreground.app != c.pending.boundApp

pure def sometimesLeaseRequested(c: ControlState): bool =
  c.requested != "" and c.lease.status != LeaseActive

pure def sometimesLeaseExhausted(c: ControlState): bool =
  c.lease.status == LeaseActive and c.lease.maxOps > 0 and c.lease.usedOps == c.lease.maxOps

pure def sometimesTakenOpOutlivesLease(c: ControlState): bool =
  c.pending.active and c.pending.started and c.lease.status == LeaseRevoked

pure def sometimesKillSwitchStopped(c: ControlState): bool =
  c.killed and c.lease.status == LeaseRevoked

pure val eval_witness_sometimesOpDispatched = (
  ("setTier", TierPrivileged, Device),
  ("observe", 1, "org.example.browser", AllowedApp, ScreenClear, Device),
  ("grantLease", 1, "org.example.browser", false, 2, 8, 1, Owner),
  ("dispatch", 1, OpClick, 1, "org.example.browser", false, 1, Agent),
)
pure val eval_witness_sometimesLaunchBeforeForeground = (
  ("setTier", TierPrivileged, Device),
  ("grantLease", 1, "org.example.browser", false, 2, 8, 1, Owner),
  ("dispatch", 1, OpLaunchPackage, 0, "org.example.browser", false, 1, Agent),
)
pure val eval_witness_sometimesLeaseRequested = (
  ("setTier", TierPrivileged, Device),
  ("requestLease", "org.example.browser", false, Agent),
)
pure val eval_witness_sometimesLeaseExhausted = (
  ("setTier", TierPrivileged, Device),
  ("observe", 1, "org.example.browser", AllowedApp, ScreenClear, Device),
  ("grantLease", 1, "org.example.browser", false, 1, 8, 1, Owner),
  ("dispatch", 1, OpClick, 1, "org.example.browser", false, 1, Agent),
)
pure val eval_witness_sometimesTakenOpOutlivesLease = (
  ("setTier", TierPrivileged, Device),
  ("observe", 1, "org.example.browser", AllowedApp, ScreenClear, Device),
  ("grantLease", 1, "org.example.browser", false, 2, 4, 1, Owner),
  ("dispatch", 1, OpClick, 1, "org.example.browser", false, 1, Agent),
  ("takeOp", 1, Device),
  ("expireLease", 5, Device),
)
pure val eval_witness_sometimesKillSwitchStopped = (
  ("setTier", TierPrivileged, Device),
  ("grantLease", 1, "org.example.browser", false, 1, 8, 1, Owner),
  ("killSwitch", Owner),
)
pure val eval_witness_canTakeOp = (
  ("setTier", TierPrivileged, Device),
  ("observe", 1, "org.example.browser", AllowedApp, ScreenClear, Device),
  ("grantLease", 1, "org.example.browser", false, 2, 8, 1, Owner),
  ("dispatch", 1, OpClick, 1, "org.example.browser", false, 1, Agent),
  ("takeOp", 1, Device),
)
pure val eval_witness_canFinish = (
  ("setTier", TierPrivileged, Device),
  ("observe", 1, "org.example.browser", AllowedApp, ScreenClear, Device),
  ("grantLease", 1, "org.example.browser", false, 2, 8, 1, Owner),
  ("dispatch", 1, OpClick, 1, "org.example.browser", false, 1, Agent),
  ("finish", 1, OutcomeDone, Device),
)
pure val eval_witness_canExpireLease = (
  ("setTier", TierPrivileged, Device),
  ("grantLease", 1, "org.example.browser", false, 1, 4, 1, Owner),
  ("expireLease", 5, Device),
)
```
