# Relationship graph

## Story: Resolve people and manage the graph inside my agent

> As an owner, I can open the graph, inspect relationships, and merge duplicate identities in my agent while keeping identity attribution explicit.

### Identity evidence is scoped by tenant and namespace before it can resolve a person

The boundary canonicalizes the identity in its original provider namespace. It binds the tenant through the authenticated agent and storage scope. Matching multiple distinct entity IDs leaves resolution ambiguous.

```quint
type GraphIdentity = { tenant: str, entity: str, identitySource: str, identityValue: str }
pure def findIdentity(rows: List[GraphIdentity], tenant: str, identitySource: str, identityValue: str): Set[str] =
  rows.select(row => row.tenant == tenant and row.identitySource == identitySource and row.identityValue == identityValue)
    .foldl(Set(), (ids, row) => ids.union(Set(row.entity)))
pure def identityResolved(rows: List[GraphIdentity], tenant: str, identitySource: str, identityValue: str): bool =
  tenant != "" and identitySource != "" and identityValue != "" and findIdentity(rows, tenant, identitySource, identityValue).size() == 1
pure def lawAbsentEvidenceCannotResolve(tenant: str, identitySource: str, identityValue: str): bool =
  not(identityResolved(List(), tenant, identitySource, identityValue))
```

### The two endpoints of a relationship must belong to the requested tenant

```quint
type GraphEntity = { space: str, entityId: str, entityName: str }
type GraphEdge = { edgeSpace: str, fromId: str, toId: str, relation: str }
pure def hasEntity(entities: List[GraphEntity], tenant: str, entityId: str): bool =
  entities.some(entity => entity.space == tenant and entity.entityId == entityId)
pure def relationshipVisible(edge: GraphEdge, entities: List[GraphEntity], tenant: str): bool =
  edge.edgeSpace == tenant and hasEntity(entities, tenant, edge.fromId) and hasEntity(entities, tenant, edge.toId)
pure def graphFor(edges: List[GraphEdge], entities: List[GraphEntity], tenant: str): List[GraphEdge] =
  edges.select(edge => relationshipVisible(edge, entities, tenant))
pure def lawVisibleRelationshipsStayInTenant(edges: List[GraphEdge], entities: List[GraphEntity], tenant: str): bool =
  graphFor(edges, entities, tenant).every(edge => edge.edgeSpace == tenant)
```

### Merging duplicates retargets the edges of that tenant and preserves other tenants

The store rewrites the entity, its aliases and edges in one transaction. Source IDs must be distinct from the existing target and resolve within the tenant. Retargeting policies for duplicate or self edges run inside the transaction.

```quint
pure def mayMergeEntities(entities: List[GraphEntity], tenant: str, targetId: str, sourceIds: Set[str]): bool =
  tenant != "" and sourceIds.size() > 0 and not(sourceIds.contains(targetId)) and
  hasEntity(entities, tenant, targetId) and sourceIds.forall(sourceId => hasEntity(entities, tenant, sourceId))
pure def redirectMergedEdge(edge: GraphEdge, tenant: str, targetId: str, sourceIds: Set[str]): GraphEdge =
  if (edge.edgeSpace != tenant) edge
  else { ...edge,
    fromId: if (sourceIds.contains(edge.fromId)) targetId else edge.fromId,
    toId: if (sourceIds.contains(edge.toId)) targetId else edge.toId }
pure def lawMergeCannotRetargetAnotherTenant(edge: GraphEdge, tenant: str, targetId: str, sourceIds: Set[str]): bool =
  edge.edgeSpace != tenant implies redirectMergedEdge(edge, tenant, targetId, sourceIds) == edge
pure def lawMergeCannotIncludeTheTarget(entities: List[GraphEntity], tenant: str, targetId: str, sourceIds: Set[str]): bool =
  mayMergeEntities(entities, tenant, targetId, sourceIds) implies not(sourceIds.contains(targetId))
pure val edgeValues = Set({ edgeSpace: "owner", fromId: "ada", toId: "grace", relation: "knows" }, { edgeSpace: "other", fromId: "ada", toId: "grace", relation: "follows" })
pure val edgesValues = Set(List(), List({ edgeSpace: "owner", fromId: "ada", toId: "grace", relation: "knows" }, { edgeSpace: "other", fromId: "ada", toId: "grace", relation: "follows" }))
pure val entitiesValues = Set(List(), List({ space: "owner", entityId: "ada", entityName: "Ada" }, { space: "owner", entityId: "grace", entityName: "Grace" }))
```

### Graph mutations preserve tenant isolation and atomic merges eliminate self-edges and duplicate edges

Entities, relationships, and identity claims mutate monotonically by revision within their tenant space. Merging source entities into a target retargets tenant edges and claims atomically while stripping any self-edges and deduplicating repeated edges, leaving other tenants untouched.

```quint
type RelationshipGraph = { revision: int, entities: List[GraphEntity], edges: List[GraphEdge], identities: List[GraphIdentity] }
pure val initial: RelationshipGraph = { revision: 0, entities: List(), edges: List(), identities: List() }
pure val spaceValues = Set("", "owner", "other")
pure val entityIdValues = Set("", "ada", "grace", "linus")
pure val entityNameValues = Set("", "Ada", "Grace", "Linus")
pure val claimValues = Set(
  { tenant: "owner", entity: "ada", identitySource: "email", identityValue: "ada@example.com" },
  { tenant: "owner", entity: "grace", identitySource: "email", identityValue: "grace@example.com" },
  { tenant: "other", entity: "ada", identitySource: "email", identityValue: "ada@other.test" },
)
pure val tenantValues = Set("", "owner", "other")
pure val targetIdValues = Set("ada", "grace")
pure val sourceIdsValues = Set(Set(), Set("grace"), Set("ada"))
pure def sameEdge(a: GraphEdge, b: GraphEdge): bool =
  a.edgeSpace == b.edgeSpace and a.fromId == b.fromId and a.toId == b.toId and a.relation == b.relation
pure def hasEdge(edges: List[GraphEdge], edge: GraphEdge): bool = edges.some(e => sameEdge(e, edge))
pure def dedupEdges(edges: List[GraphEdge]): List[GraphEdge] =
  edges.foldl(List(), (acc, e) => if (acc.some(x => sameEdge(x, e))) acc else acc.append(e))
pure def cleanMergedEdges(edges: List[GraphEdge], tenant: str, targetId: str, sourceIds: Set[str]): List[GraphEdge] =
  dedupEdges(edges.listMap(e => redirectMergedEdge(e, tenant, targetId, sourceIds)).select(e => e.edgeSpace != tenant or e.fromId != e.toId))
pure def redirectIdentity(row: GraphIdentity, tenant: str, targetId: str, sourceIds: Set[str]): GraphIdentity =
  if (row.tenant == tenant and sourceIds.contains(row.entity)) { ...row, entity: targetId } else row
pure def canAddEntity(s: RelationshipGraph, space: str, entityId: str, entityName: str): bool =
  space != "" and entityId != "" and entityName != "" and not(hasEntity(s.entities, space, entityId))
pure def addEntity(s: RelationshipGraph, space: str, entityId: str, entityName: str): RelationshipGraph =
  { ...s, revision: s.revision + 1, entities: s.entities.append({ space: space, entityId: entityId, entityName: entityName }) }
pure def canAddRelationship(s: RelationshipGraph, edge: GraphEdge): bool =
  edge.edgeSpace != "" and edge.relation != "" and edge.fromId != edge.toId and
  hasEntity(s.entities, edge.edgeSpace, edge.fromId) and hasEntity(s.entities, edge.edgeSpace, edge.toId) and
  not(hasEdge(s.edges, edge))
pure def addRelationship(s: RelationshipGraph, edge: GraphEdge): RelationshipGraph =
  { ...s, revision: s.revision + 1, edges: s.edges.append(edge) }
pure def canRecordIdentity(s: RelationshipGraph, claim: GraphIdentity): bool =
  claim.tenant != "" and claim.identitySource != "" and claim.identityValue != "" and
  hasEntity(s.entities, claim.tenant, claim.entity) and not(s.identities.includes(claim))
pure def recordIdentity(s: RelationshipGraph, claim: GraphIdentity): RelationshipGraph =
  { ...s, revision: s.revision + 1, identities: s.identities.append(claim) }
pure def canMergeGraphEntities(s: RelationshipGraph, tenant: str, targetId: str, sourceIds: Set[str]): bool =
  mayMergeEntities(s.entities, tenant, targetId, sourceIds)
pure def mergeGraphEntities(s: RelationshipGraph, tenant: str, targetId: str, sourceIds: Set[str]): RelationshipGraph = {
  revision: s.revision + 1,
  entities: s.entities.select(e => e.space != tenant or not(sourceIds.contains(e.entityId))),
  edges: cleanMergedEdges(s.edges, tenant, targetId, sourceIds),
  identities: s.identities.listMap(r => redirectIdentity(r, tenant, targetId, sourceIds)),
}
pure def alwaysNoSelfEdges(s: RelationshipGraph): bool = s.edges.every(e => e.fromId != e.toId)
pure def alwaysRevisionIsNonNegative(s: RelationshipGraph): bool = s.revision >= 0
pure def stepRevisionAdvancesOnEveryMutation(before: RelationshipGraph, after: RelationshipGraph): bool =
  after.revision == before.revision + 1
pure def alwaysEdgesAreDistinct(s: RelationshipGraph): bool =
  s.edges.every(e => s.edges.select(o => sameEdge(o, e)).length() == 1)
pure def sometimesMergedAfterEdgeAdded(s: RelationshipGraph): bool =
  s.revision >= 4 and s.entities.length() >= 1 and s.identities.length() >= 1
pure val eval_witness_sometimesMergedAfterEdgeAdded = (
  ("addEntity", "owner", "ada", "Ada"),
  ("addEntity", "owner", "grace", "Grace"),
  ("addRelationship", { edgeSpace: "owner", fromId: "ada", toId: "grace", relation: "knows" }),
  ("recordIdentity", { tenant: "owner", entity: "grace", identitySource: "email", identityValue: "grace@example.com" }),
  ("mergeGraphEntities", "owner", "ada", Set("grace")),
)
pure def sometimesMultiTenantGraph(s: RelationshipGraph): bool =
  s.entities.some(e => e.space == "owner") and s.entities.some(e => e.space == "other")
pure val eval_witness_sometimesMultiTenantGraph = (
  ("addEntity", "owner", "ada", "Ada"),
  ("addEntity", "other", "ada", "Ada"),
)
```

### RELATIONSHIPS manages non-identity graph nodes and edges and RELATIONSHIPS_CONTEXT summarizes them

The agent exposes non-identity graph operations (`add_entity`, `add_relationship`, `list_relationships`, `resolve_identity`) for members while identity merges remain deterministic owner authority operations. The context provider summarizes tenant relationships for turns that request it.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type RelationshipsActionInput =
  | AddEntity({ entityId: str, entityName: str })
  | AddRelationship({ fromId: str, toId: str, relation: str })
  | ListRelationships({ entityId: O::MaybeText })
  | ResolveIdentity({ identitySource: str, identityValue: str })
pure val relationshipsAction: Action = { name: "RELATIONSHIPS", contexts: Set(C::General), ownContexts: Set(), role: Z::User, via: Map(), machine: reflected, effects: [] }
pure val relationshipsContextProvider: Provider = { name: "RELATIONSHIPS_CONTEXT", contexts: Set(C::General), ownContexts: Set(), role: Z::User, ownerOnly: false }
```
