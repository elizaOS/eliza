# Asynchronous context scopes

The source is `packages/core/src/utils/async-context-manager.ts` at
`72fed7e4069ecd35d61d886ab6eec5c02c137517`. The current implementation
delegates to Node `AsyncLocalStorage`. This model specifies context
inheritance and restoration for logical continuations. The future Effect
adapter must preserve the public `run` and `active` behavior through real
asynchronous and exceptional continuations.

Core is browser-safe, so it names no Node module: it finds the host's own
`AsyncLocalStorage` (Node's `process.getBuiltinModule`), and a host may
register another storage. A host with none refuses every scope (the last
rule below).

## Story: Keep concurrent turn context isolated

> As a runtime caller, I want the context I enter to reach only my own
> continuations, so that concurrent turns never read each other's context.

As a runtime caller, I enter a scope with a context, inherit that context
in continuations created inside it, and recover the outer context when
the scope returns or throws. A peer continuation keeps its own context.

### A continuation owns its current context and restoration stack

```quint
type ContextValue = NoContext | ContextReference({ identity: str })
pure val emptyContext: ContextValue = NoContext
type Continuation = { id: str, activeContext: ContextValue, stack: List[ContextValue] }
type ContextScopes = { continuations: List[Continuation] }
pure val initial: ContextScopes = { continuations: List() }
pure def hasContinuation(s: ContextScopes, id: str): bool = s.continuations.some(continuation => continuation.id == id)
pure def observedContext(s: ContextScopes, id: str): ContextValue = s.continuations.select(continuation => continuation.id == id).nthOr(0, { id: id, activeContext: emptyContext, stack: List() }).activeContext
pure def canCreateRoot(s: ContextScopes, id: str): bool = not(hasContinuation(s, id))
pure def createRoot(s: ContextScopes, id: str): ContextScopes = { continuations: s.continuations.append({ id: id, activeContext: emptyContext, stack: List() }) }
pure def canForkContinuation(s: ContextScopes, parentId: str, childId: str): bool = hasContinuation(s, parentId) and not(hasContinuation(s, childId))
pure def forkContinuation(s: ContextScopes, parentId: str, childId: str): ContextScopes = { continuations: s.continuations.append({ id: childId, activeContext: observedContext(s, parentId), stack: List() }) }
pure def canEnterScope(s: ContextScopes, id: str, identity: str): bool = hasContinuation(s, id)
pure def enterScope(s: ContextScopes, id: str, identity: str): ContextScopes = { continuations: s.continuations.listMap(continuation => if (continuation.id == id) { ...continuation, activeContext: ContextReference({ identity: identity }), stack: continuation.stack.append(continuation.activeContext) } else continuation) }
pure def canLeaveScope(s: ContextScopes, id: str): bool = s.continuations.some(continuation => continuation.id == id and continuation.stack.length() > 0)
pure def leaveScope(s: ContextScopes, id: str): ContextScopes = { continuations: s.continuations.listMap(continuation => if (continuation.id == id and continuation.stack.length() > 0) { ...continuation, activeContext: continuation.stack.nthOr(continuation.stack.length() - 1, emptyContext), stack: continuation.stack.removeAt(continuation.stack.length() - 1) } else continuation) }
pure val idValues = Set("parent", "child", "peer")
pure val parentIdValues = idValues
pure val childIdValues = idValues
pure val identityValues = Set("turn-one", "turn-two")
pure def alwaysContinuationIdsAreUnique(s: ContextScopes): bool = s.continuations.every(continuation => s.continuations.select(other => other.id == continuation.id).length() == 1)
pure def stepExistingContinuationsRemainRegistered(before: ContextScopes, after: ContextScopes): bool =
  before.continuations.every(continuation => after.continuations.some(other => other.id == continuation.id))
pure def sometimesNestedScope(s: ContextScopes): bool = s.continuations.some(continuation => continuation.stack.length() > 1)
pure def sometimesDistinctConcurrentContexts(s: ContextScopes): bool = s.continuations.some(left => s.continuations.some(right => left.id != right.id and left.activeContext != right.activeContext))
```

### Scope restoration and peer isolation are exact for every context value

```quint
pure def lawEnterThenLeaveRestores(s: ContextScopes, id: str, identity: str): bool =
  leaveScope(enterScope(s, id, identity), id) == s
pure def lawPeerContextUnchanged(s: ContextScopes, id: str, peerId: str, identity: str): bool =
  id != peerId implies observedContext(enterScope(s, id, identity), peerId) == observedContext(s, peerId)
pure val sValues = Set(initial, { continuations: List({ id: "parent", activeContext: emptyContext, stack: List() }) })
```

### A scope on a host with no asynchronous storage is refused before its callback runs

A host with no storage that carries a context across `await` cannot keep a
scope: a synchronous stack would drop the context at the scope's first
continuation, and a check that reads it there, such as the action gate's
request policy, would pass open. Entering a scope there throws
`AsyncContextUnavailableError` before the callback runs, so no continuation
observes a changed context, and reading the context finds none.

```quint
pure def scopeOutcome(storage: bool, s: ContextScopes, id: str, identity: str): ContextScopes =
  if (storage and canEnterScope(s, id, identity)) enterScope(s, id, identity) else s
pure def lawScopeWithoutStorageChangesNoContext(storage: bool, s: ContextScopes, id: str, identity: str): bool =
  not(storage) implies scopeOutcome(storage, s, id, identity) == s
pure val storageValues = Set(true, false)
```

## Story: Avoid duplicate hooks for one delivered model chunk

> As the message service, I want to skip my chunk hook while the current
> continuation is already inside model chunk delivery, so that one chunk
> never fires the hook twice. Peer continuations keep their own depth.

### Entering and leaving a chunk scope preserve inherited depth exactly

The process-shared `elizaos.modelStreamChunkDeliveryDepth` `AsyncLocalStorage`
in `streaming-context.ts` stores a numeric depth independently from streaming
manager identity, using the same continuation isolation and restoration
semantics as above. A new continuation inherits its parent's depth. Entering
chunk delivery raises the current continuation's depth by one and leaving
restores the exact depth it had, whether the callback returned or threw; a
peer's depth never changes. The message service skips its hook exactly when
the current depth is positive.

```quint
pure def chunkScopeDepth(s: ContextScopes, id: str): int =
  s.continuations.select(continuation => continuation.id == id).nthOr(0, { id: id, activeContext: emptyContext, stack: List() }).stack.length()
pure def insideChunkDelivery(s: ContextScopes, id: str): bool =
  observedContext(s, id) != emptyContext
pure def skipMessageServiceHook(depth: int): bool = depth > 0
pure def nextChunkDepth(depth: int): int = depth + 1
pure def lawChunkDeliveryRaisesDepthAndSkipsHook(depth: int): bool =
  depth >= 0 implies (nextChunkDepth(depth) == depth + 1 and skipMessageServiceHook(nextChunkDepth(depth)))
pure def lawZeroChunkDepthRunsHook(depth: int): bool =
  depth <= 0 implies not(skipMessageServiceHook(depth))
pure def lawChunkScopeEnterThenLeaveRestores(s: ContextScopes, id: str): bool =
  chunkScopeDepth(leaveScope(enterScope(s, id, "chunk"), id), id) == chunkScopeDepth(s, id)
    and insideChunkDelivery(leaveScope(enterScope(s, id, "chunk"), id), id) == insideChunkDelivery(s, id)
pure def lawChunkScopePeerUnchanged(s: ContextScopes, id: str, peerId: str): bool =
  id != peerId implies insideChunkDelivery(enterScope(s, id, "chunk"), peerId) == insideChunkDelivery(s, peerId)
pure val depthValues = Set(0, 1, 2)
pure val peerIdValues = idValues
```
