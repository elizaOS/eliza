# Knowledge document views

## Story: Find and manage the documents I am allowed to use

> As a viewer, I can browse and open accessible documents; as the owner of a document, I can manage its pins and sharing.

### Access follows the document owner, the resolved sharing audience, and the document's removal state

The shell uses the same resolved principal for a list, a detail request, and retrieval. Its authenticated principal is independent of request body fields. Documents still being indexed can be opened when readable; only indexed documents can contribute to retrieval.

```quint
type DocumentScope = OwnerDocument | SharedDocument | PublicDocument
type DocumentState = IndexingDocument | ReadyDocument | FailedDocument | RemovedDocument
type KnowledgeDocument = { docId: str, documentOwner: str, documentScope: DocumentScope, audience: Set[str], documentState: DocumentState, title: str }
pure def documentReadable(row: KnowledgeDocument, viewer: str): bool =
  row.documentState != RemovedDocument and viewer != "" and
  (row.documentOwner == viewer or row.documentScope == PublicDocument or
  (row.documentScope == SharedDocument and row.audience.contains(viewer)))
pure def visibleDocuments(rows: List[KnowledgeDocument], viewer: str): List[KnowledgeDocument] =
  rows.select(row => documentReadable(row, viewer))
pure def searchableDocuments(rows: List[KnowledgeDocument], viewer: str): List[KnowledgeDocument] =
  rows.select(row => documentReadable(row, viewer) and row.documentState == ReadyDocument)
pure def lawPrivateDocumentStaysWithItsOwner(row: KnowledgeDocument, viewer: str): bool =
  (row.documentScope == OwnerDocument and documentReadable(row, viewer)) implies row.documentOwner == viewer
pure def lawRetrievedDocumentsAreReady(rows: List[KnowledgeDocument], viewer: str): bool =
  searchableDocuments(rows, viewer).every(row => row.documentState == ReadyDocument and documentReadable(row, viewer))
```

### Ownership is required for changes to a document or its audience

```quint
pure def documentManageable(row: KnowledgeDocument, viewer: str): bool =
  viewer != "" and viewer == row.documentOwner and row.documentState != RemovedDocument
pure def lawDocumentManagementRequiresOwnership(row: KnowledgeDocument, viewer: str): bool =
  documentManageable(row, viewer) implies viewer == row.documentOwner
pure val rowValues = Set({ docId: "d1", documentOwner: "owner", documentScope: OwnerDocument, audience: Set(), documentState: ReadyDocument, title: "Notes" }, { docId: "d2", documentOwner: "other", documentScope: SharedDocument, audience: Set("owner"), documentState: IndexingDocument, title: "Shared" })
pure val rowsValues = Set(List(), List({ docId: "d1", documentOwner: "owner", documentScope: OwnerDocument, audience: Set(), documentState: ReadyDocument, title: "Notes" }, { docId: "d2", documentOwner: "other", documentScope: SharedDocument, audience: Set("owner"), documentState: IndexingDocument, title: "Shared" }))
```

## Story: Track each document through ingestion, indexing, pinning, sharing, and removal

> As an owner, I want each document I ingest to move cleanly through indexing, ready or failed states, pinning, audience sharing, and irreversible removal.

### A document begins indexing on ingest, transitions to ready with indexed chunks or failed, and can be pinned, shared, or removed only by its owner

Each ingested document starts in `IndexingDocument` with a non-empty identifier, owner, and title, zero chunks, and `pinned` false. Only an `IndexingDocument` can complete indexing into `ReadyDocument` (with at least one indexed chunk) or transition to `FailedDocument`. Only the document's owner may toggle pins, update sharing scope and audience, or remove the document. Non-shared scopes carry an empty audience. Once removed, a document stays removed, unpinned, and immutable.

```quint
type KnowledgeLifecycle = {
  created: bool,
  doc: KnowledgeDocument,
  pinned: bool,
  chunkCount: int,
  revision: int
}
pure val initial: KnowledgeLifecycle = {
  created: false,
  doc: { docId: "", documentOwner: "", documentScope: OwnerDocument, audience: Set(), documentState: RemovedDocument, title: "" },
  pinned: false,
  chunkCount: 0,
  revision: 0
}
pure val docIdValues = Set("doc-1", "")
pure val ownerIdValues = Set("owner", "other", "")
pure val actorValues = Set("owner", "other", "")
pure val titleValues = Set("Notes", "")
pure val scopeValues = Set(OwnerDocument, SharedDocument, PublicDocument)
pure val audienceValues = Set(Set(), Set("member"))
pure val chunkCountValues = Set(0, 1, 3)
pure def canIngest(s: KnowledgeLifecycle, docId: str, ownerId: str, scope: DocumentScope, audience: Set[str], title: str): bool =
  not(s.created) and docId != "" and ownerId != "" and title != "" and (scope == SharedDocument or audience.size() == 0)
pure def ingest(s: KnowledgeLifecycle, docId: str, ownerId: str, scope: DocumentScope, audience: Set[str], title: str): KnowledgeLifecycle = {
  created: true,
  doc: { docId: docId, documentOwner: ownerId, documentScope: scope, audience: audience, documentState: IndexingDocument, title: title },
  pinned: false,
  chunkCount: 0,
  revision: 1
}
pure def canCompleteIndex(s: KnowledgeLifecycle, chunkCount: int): bool =
  s.created and s.doc.documentState == IndexingDocument and chunkCount > 0
pure def completeIndex(s: KnowledgeLifecycle, chunkCount: int): KnowledgeLifecycle =
  { ...s, doc: { ...s.doc, documentState: ReadyDocument }, chunkCount: chunkCount, revision: s.revision + 1 }
pure def canFailIndex(s: KnowledgeLifecycle): bool =
  s.created and s.doc.documentState == IndexingDocument
pure def failIndex(s: KnowledgeLifecycle): KnowledgeLifecycle =
  { ...s, doc: { ...s.doc, documentState: FailedDocument }, chunkCount: 0, revision: s.revision + 1 }
pure def canSetPinned(s: KnowledgeLifecycle, actor: str, pinned: bool): bool =
  s.created and documentManageable(s.doc, actor) and s.pinned != pinned
pure def setPinned(s: KnowledgeLifecycle, actor: str, pinned: bool): KnowledgeLifecycle =
  { ...s, pinned: pinned, revision: s.revision + 1 }
pure def canUpdateAudience(s: KnowledgeLifecycle, actor: str, scope: DocumentScope, audience: Set[str]): bool =
  s.created and documentManageable(s.doc, actor) and (scope == SharedDocument or audience.size() == 0)
pure def updateAudience(s: KnowledgeLifecycle, actor: str, scope: DocumentScope, audience: Set[str]): KnowledgeLifecycle =
  { ...s, doc: { ...s.doc, documentScope: scope, audience: audience }, revision: s.revision + 1 }
pure def canRemoveDocument(s: KnowledgeLifecycle, actor: str): bool =
  s.created and documentManageable(s.doc, actor)
pure def removeDocument(s: KnowledgeLifecycle, actor: str): KnowledgeLifecycle =
  { ...s, doc: { ...s.doc, documentState: RemovedDocument }, pinned: false, revision: s.revision + 1 }
pure def alwaysReadyDocumentHasChunks(s: KnowledgeLifecycle): bool =
  (s.created and s.doc.documentState == ReadyDocument) implies s.chunkCount > 0
pure def alwaysCreatedDocumentHasIdentity(s: KnowledgeLifecycle): bool =
  s.created implies (s.doc.docId != "" and s.doc.documentOwner != "" and s.doc.title != "" and s.revision >= 1)
pure def alwaysUncreatedDocumentIsEmpty(s: KnowledgeLifecycle): bool =
  not(s.created) implies (s.doc.docId == "" and s.doc.documentState == RemovedDocument and not(s.pinned) and s.chunkCount == 0 and s.revision == 0)
pure def alwaysRemovedDocumentIsUnpinned(s: KnowledgeLifecycle): bool =
  s.doc.documentState == RemovedDocument implies not(s.pinned)
pure def alwaysAudienceScopedToShared(s: KnowledgeLifecycle): bool =
  s.doc.documentScope != SharedDocument implies s.doc.audience.size() == 0
pure def stepRemovedDocumentStaysRemoved(before: KnowledgeLifecycle, after: KnowledgeLifecycle): bool =
  (before.created and before.doc.documentState == RemovedDocument) implies (after.created and after.doc.documentState == RemovedDocument and before.revision == after.revision and not(after.pinned))
pure def stepRevisionMonotonic(before: KnowledgeLifecycle, after: KnowledgeLifecycle): bool =
  after.revision >= before.revision
pure def stepOwnerNeverChangesOnceCreated(before: KnowledgeLifecycle, after: KnowledgeLifecycle): bool =
  before.created implies (after.created and before.doc.docId == after.doc.docId and before.doc.documentOwner == after.doc.documentOwner)
pure def sometimesDocumentReadyAndPinned(s: KnowledgeLifecycle): bool =
  s.created and s.doc.documentState == ReadyDocument and s.pinned and s.chunkCount > 0
pure val eval_witness_sometimesDocumentReadyAndPinned = (
  ("ingest", "doc-1", "owner", OwnerDocument, Set(), "Notes"),
  ("completeIndex", 3),
  ("setPinned", "owner", true)
)
pure def sometimesDocumentRemoved(s: KnowledgeLifecycle): bool =
  s.created and s.doc.documentState == RemovedDocument
pure val eval_witness_sometimesDocumentRemoved = (
  ("ingest", "doc-1", "owner", OwnerDocument, Set(), "Notes"),
  ("removeDocument", "owner")
)
```

## Story: Expose knowledge search, management, and context through the agent runtime

> As an agent runtime and participant, I want a knowledge service, a unified knowledge action, and a knowledge context provider so accessible documents can be ingested, searched, pinned, shared, and removed safely.

### Knowledge documents are managed by one knowledge service, controlled by KNOWLEDGE, and summarized by KNOWLEDGE_CONTEXT

`KnowledgeService` owns the `"knowledge"` service key and drives every document lifecycle transition alongside read and search operations. `KNOWLEDGE` handles document ingestion, search, listing, reading, pinning, sharing, and removal while filing durable receipts for every state change. `KNOWLEDGE_CONTEXT` exposes readable pinned and ready documents to the turn.

```quint
import agent.* from "../kinds/agent"
import service.* from "../kinds/service"
import actionInput as O from "../core/actionInput"
pure val knowledgeDocumentService: Service = {
  key: "knowledge",
  allowsMultiple: false,
  drives: Map(
    "ingestDocument" -> "ingest",
    "completeDocumentIndex" -> "completeIndex",
    "failDocumentIndex" -> "failIndex",
    "pinDocument" -> "setPinned",
    "shareDocument" -> "updateAudience",
    "removeDocument" -> "removeDocument"
  ),
  reads: Set(
    "listDocuments",
    "readDocument",
    "searchDocuments",
    "getDocumentChunks",
    "getLifecycle"
  ),
  machine: reflected
}
type KnowledgeScopeInput = OwnerScope | SharedScope | PublicScope
type MaybeScopeInput = NoScopeInput | SomeScopeInput({ given: KnowledgeScopeInput })
type MaybeAudience = NoAudience | SomeAudience({ given: List[str] })
type KnowledgeActionInput =
  IngestDocument({ docId: O::MaybeText, title: str, content: str, scope: MaybeScopeInput, audience: MaybeAudience })
  | SearchKnowledge({ query: str, limit: O::MaybeInt })
  | ListKnowledge({ indexedOnly: O::MaybeFlag })
  | ReadKnowledge({ docId: str })
  | PinKnowledge({ docId: str, pinned: bool })
  | ShareKnowledge({ docId: str, scope: KnowledgeScopeInput, audience: MaybeAudience })
  | RemoveKnowledge({ docId: str })
pure val knowledgeAction: Action = {
  name: "KNOWLEDGE",
  contexts: Set(C::General, C::Knowledge, C::Documents),
  ownContexts: Set("knowledge"),
  role: Z::User,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "knowledge.ingest", on: "IngestDocument", resource: "knowledge.document", binding: Step("ingest"), commit: Durable },
    { name: "knowledge.index", on: "IngestDocument", resource: "knowledge.document", binding: Step("completeIndex"), commit: Durable },
    { name: "knowledge.pin", on: "PinKnowledge", resource: "knowledge.document", binding: Step("setPinned"), commit: Durable },
    { name: "knowledge.share", on: "ShareKnowledge", resource: "knowledge.document", binding: Step("updateAudience"), commit: Durable },
    { name: "knowledge.remove", on: "RemoveKnowledge", resource: "knowledge.document", binding: Step("removeDocument"), commit: Durable }
  ]
}
pure val knowledgeContextProvider: Provider = {
  name: "KNOWLEDGE_CONTEXT",
  contexts: Set(C::General, C::Knowledge, C::Documents),
  ownContexts: Set("knowledge"),
  role: Z::Guest,
  ownerOnly: false
}
```
