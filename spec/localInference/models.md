# Local models

The device keeps a curated catalog of models it may run. The owner can
download, verify and install a model and assign it to one or more slots.
The slots cover small and large text, embeddings, speech output,
transcription, local PII routing and local PII detection. At most one
installed chat model can be active in the text engine. The agent host
reads this state through model settings. Clients change it through the
events below.

Each catalog model has a role: a chat model serves the text, embedding
and speech slots, an embedding model only the embedding slot, a PII router
model only the PII router slot, and a PII detector model only the PII
detector slot. The model's manifest records
whether its evaluations passed; a model whose evaluations failed is a
candidate that may be installed and inspected but never activated.

## Story: Run a model of my choice on my device

> As an owner, I want to download a model, choose which model serves each
> kind of request, and switch the active model, without the agent ever
> pointing at a model that is not on the device.

### Only a model in the curated catalog is downloaded, and only when it is not already present

```quint
type ModelRole = ChatRole | EmbeddingRole | PiiRouterRole | PiiDetectorRole
type InstallPhase = NotInstalled | Downloading | Installed | Unreadable
type LocalModel = { role: ModelRole, install: InstallPhase, evalsPassed: bool }
type ModelSlot = TextSmallSlot | TextLargeSlot | EmbeddingSlot | SpeechSlot | TranscriptionSlot | PiiRouterSlot | PiiDetectorSlot
type ActiveStatus = ActiveIdle | ActiveLoading | ActiveReady | ActiveFailed
type LocalModels = { models: str -> LocalModel, active: str, activeStatus: ActiveStatus, assignments: ModelSlot -> str, assignmentsReadable: bool }
pure val catalog = Set("model1", "model2", "model3", "model4")
pure val absentModel: LocalModel = { role: ChatRole, install: NotInstalled, evalsPassed: false }
pure val allSlots = List(TextSmallSlot, TextLargeSlot, EmbeddingSlot, SpeechSlot, TranscriptionSlot, PiiRouterSlot, PiiDetectorSlot)
pure val initial: LocalModels = {
  models: Map()
    .put("model1", { role: ChatRole, install: NotInstalled, evalsPassed: false })
    .put("model2", { role: EmbeddingRole, install: NotInstalled, evalsPassed: false })
    .put("model3", { role: PiiRouterRole, install: NotInstalled, evalsPassed: false })
    .put("model4", { role: PiiDetectorRole, install: NotInstalled, evalsPassed: false }),
  active: "", activeStatus: ActiveIdle, assignments: Map(), assignmentsReadable: true
}
pure def modelOf(s: LocalModels, modelId: str): LocalModel = s.models.getOr(modelId, absentModel)
pure def installed(s: LocalModels, modelId: str): bool = catalog.contains(modelId) and modelOf(s, modelId).install == Installed
pure def assignedTo(s: LocalModels, slot: ModelSlot): str = s.assignments.getOr(slot, "")
pure def withInstall(modelId: str, s: LocalModels, install: InstallPhase, evalsPassed: bool): LocalModels =
  { ...s, models: s.models.put(modelId, { ...modelOf(s, modelId), install: install, evalsPassed: evalsPassed }) }
pure val modelIdValues = Set("", "model1", "model2", "model3", "model4", "model5")
pure def canStartDownload(s: LocalModels, modelId: str): bool = catalog.contains(modelId) and modelOf(s, modelId).install == NotInstalled
pure def startDownload(s: LocalModels, modelId: str): LocalModels = withInstall(modelId, s, Downloading, false)
```

### A download is installed only when every file matches its published digest

A download whose bytes do not match is discarded, and so is a cancelled
download: the model stays absent. An installed model records whether its
manifest's evaluations passed.

```quint
pure def canCancelDownload(s: LocalModels, modelId: str): bool = modelOf(s, modelId).install == Downloading
pure def cancelDownload(s: LocalModels, modelId: str): LocalModels = withInstall(modelId, s, NotInstalled, false)
pure def canFinishDownload(s: LocalModels, modelId: str): bool = modelOf(s, modelId).install == Downloading
pure def finishDownload(s: LocalModels, modelId: str, digestMatches: bool, evalsPassed: bool): LocalModels =
  if (digestMatches) withInstall(modelId, s, Installed, evalsPassed) else withInstall(modelId, s, NotInstalled, false)
```

### A slot is assigned only to an installed model whose role serves it, one slot per change

An embedding model serves only the embedding slot, a PII router model
serves only the PII router slot, and a PII detector model serves only
the PII detector slot. Assigning or clearing
one slot reads, changes and writes the assignments under one lock, so two
changes never lose one another and no other slot changes.

```quint
pure def servesSlot(role: ModelRole, slot: ModelSlot): bool =
  if (role == EmbeddingRole) slot == EmbeddingSlot
  else if (role == PiiRouterRole) slot == PiiRouterSlot
  else if (role == PiiDetectorRole) slot == PiiDetectorSlot
  else slot != PiiRouterSlot and slot != PiiDetectorSlot
pure def canAssignModel(s: LocalModels, slot: ModelSlot, modelId: str): bool =
  s.assignmentsReadable and installed(s, modelId) and servesSlot(modelOf(s, modelId).role, slot)
pure def assignModel(s: LocalModels, slot: ModelSlot, modelId: str): LocalModels = { ...s, assignments: s.assignments.put(slot, modelId) }
pure def canClearAssignment(s: LocalModels, slot: ModelSlot): bool = s.assignmentsReadable
pure def clearAssignment(s: LocalModels, slot: ModelSlot): LocalModels = { ...s, assignments: s.assignments.put(slot, "") }
pure def canSetAssignment(s: LocalModels, slot: ModelSlot, modelId: str): bool =
  if (modelId == "") canClearAssignment(s, slot) else canAssignModel(s, slot, modelId)
pure def setAssignment(s: LocalModels, slot: ModelSlot, modelId: str): LocalModels =
  if (modelId == "") clearAssignment(s, slot) else assignModel(s, slot, modelId)
pure def slotsChanged(before: LocalModels, after: LocalModels): int =
  allSlots.foldl(0, (n, slot) => if (assignedTo(before, slot) != assignedTo(after, slot)) n + 1 else n)
pure def stepOneAssignmentPerChange(before: LocalModels, via: str, after: LocalModels): bool =
  (via == "assignModel" or via == "clearAssignment" or via == "setAssignment") implies slotsChanged(before, after) <= 1
pure def alwaysSlotsMatchTheirModelsRole(s: LocalModels): bool =
  allSlots.foldl(true, (ok, slot) => ok and (assignedTo(s, slot) == "" or servesSlot(modelOf(s, assignedTo(s, slot)).role, slot)))
```

### An unreadable assignment record is reported, never rewritten from empty

When the stored assignments cannot be read, nothing that writes them is
allowed until they are readable again, so the owner's choices are never
replaced by an empty default.

```quint
pure def canAssignmentsUnreadable(s: LocalModels): bool = s.assignmentsReadable
pure def assignmentsUnreadable(s: LocalModels): LocalModels = { ...s, assignmentsReadable: false }
pure def canAssignmentsRepaired(s: LocalModels): bool = not(s.assignmentsReadable)
pure def assignmentsRepaired(s: LocalModels): LocalModels = { ...s, assignmentsReadable: true }
pure def stepUnreadableAssignmentsAreKept(before: LocalModels, after: LocalModels): bool =
  not(before.assignmentsReadable) implies slotsChanged(before, after) == 0
```

### Only an installed model whose evaluations passed is activated

Only a chat model can be active in the text engine. An embedding model,
PII router or PII detector runs through its assigned slot independently.
Activation assigns the chat model to every slot its role serves and starts
loading it. Loading ends ready or failed. An idle engine has no active
model; a failed load retains the selected model and its failed status, so
requests can report that it is unavailable.

```quint
pure def canActivateModel(s: LocalModels, modelId: str): bool =
  installed(s, modelId) and modelOf(s, modelId).role == ChatRole and modelOf(s, modelId).evalsPassed and
  s.assignmentsReadable and s.activeStatus != ActiveLoading
pure def activateModel(s: LocalModels, modelId: str): LocalModels = {
  val role = modelOf(s, modelId).role
  { ...s, active: modelId, activeStatus: ActiveLoading,
    assignments: allSlots.foldl(s.assignments, (m, slot) => if (servesSlot(role, slot)) m.put(slot, modelId) else m) }
}
pure def canFinishLoading(s: LocalModels, loaded: bool): bool = s.activeStatus == ActiveLoading
pure def finishLoading(s: LocalModels, loaded: bool): LocalModels = { ...s, activeStatus: if (loaded) ActiveReady else ActiveFailed }
pure def canDeactivateModel(s: LocalModels): bool = s.active != ""
pure def deactivateModel(s: LocalModels): LocalModels = { ...s, active: "", activeStatus: ActiveIdle }
pure def alwaysActiveModelPassedItsChecks(s: LocalModels): bool =
  (s.active == "") == (s.activeStatus == ActiveIdle) and
  (s.active != "" implies (installed(s, s.active) and modelOf(s, s.active).role == ChatRole and modelOf(s, s.active).evalsPassed))
```

### Removing a model first unloads it and clears every slot that named it

The registry entry and files are removed only together with the slots
that named the model, so no slot and no active model ever names a model
that is not on the device.

```quint
pure def canUninstallModel(s: LocalModels, modelId: str): bool = installed(s, modelId) and s.assignmentsReadable
pure def uninstallModel(s: LocalModels, modelId: str): LocalModels = {
  val unloaded = if (s.active == modelId) { ...s, active: "", activeStatus: ActiveIdle } else s
  { ...withInstall(modelId, unloaded, NotInstalled, false),
    assignments: allSlots.foldl(s.assignments, (m, slot) => if (m.getOr(slot, "") == modelId) m.put(slot, "") else m) }
}
pure def alwaysAssignedModelsAreInstalled(s: LocalModels): bool =
  allSlots.foldl(true, (ok, slot) => ok and (assignedTo(s, slot) == "" or installed(s, assignedTo(s, slot))))
```

### A model whose files cannot be read is reported unreadable, never as absent

A model directory, file or install record that exists but cannot be read,
for a permission or input/output failure rather than a missing path, leaves
the model unreadable, with the failure's code. The agent keeps running
without it: nothing downloads over it, no slot or activation names it, and
its install record is kept for when the device can read it again. A model
file staged on the device before the agent first ran is treated the same:
one that exists but cannot be read is unreadable, so no download replaces
the packaged model. When the models directory or the install record itself
cannot be read, every model is unreadable.

```quint
pure def canModelUnreadable(s: LocalModels, modelId: str): bool = catalog.contains(modelId) and modelOf(s, modelId).install == NotInstalled
pure def modelUnreadable(s: LocalModels, modelId: str): LocalModels = withInstall(modelId, s, Unreadable, false)
pure def stepUnreadableModelsStayUnreadable(before: LocalModels, after: LocalModels): bool =
  catalog.forall(m => modelOf(before, m).install == Unreadable implies modelOf(after, m).install == Unreadable)
```

### Loading a model settles

```quint
pure val fair_finishLoading = "weak"
pure def leadsToLoadingSettles(s: LocalModels, later: LocalModels): bool =
  s.activeStatus == ActiveLoading implies later.activeStatus != ActiveLoading
```

### A model can be downloaded, assigned, activated, kept assigned while its record is unreadable, and reported unreadable

```quint
pure def sometimesActiveModelReady(s: LocalModels): bool = s.activeStatus == ActiveReady
pure def sometimesLoadFailed(s: LocalModels): bool = s.activeStatus == ActiveFailed
pure def sometimesEmbeddingModelAssigned(s: LocalModels): bool = assignedTo(s, EmbeddingSlot) == "model2"
pure def sometimesPiiDetectorAssigned(s: LocalModels): bool = assignedTo(s, PiiDetectorSlot) == "model4"
pure def sometimesUnreadableAssignmentsKept(s: LocalModels): bool = not(s.assignmentsReadable) and assignedTo(s, TextLargeSlot) != ""
pure def sometimesCandidateInstalled(s: LocalModels): bool = installed(s, "model1") and not(modelOf(s, "model1").evalsPassed)
pure def sometimesModelUnreadable(s: LocalModels): bool = modelOf(s, "model2").install == Unreadable and installed(s, "model1")
```

### Each change to the local models has a route of its own that sends its step, and the models are read over one more

The owner's client reads the models with a GET that sends nothing, and each
other route sends the one step it names. Scoring the end of a spoken turn
sends no step, so that route is not declared here.

```quint
import endpoint.* from "../kinds/endpoint"
pure val modelsRoute: Endpoint = { method: Get, path: "/api/local-inference/models", does: "", as: "", machine: reflected }
pure val downloadRoute: Endpoint = { method: Post, path: "/api/local-inference/downloads", does: "startDownload", as: "", machine: reflected }
pure val cancelDownloadRoute: Endpoint = { method: Delete, path: "/api/local-inference/downloads/{modelId}", does: "cancelDownload", as: "", machine: reflected }
pure val assignRoute: Endpoint = { method: Post, path: "/api/local-inference/assignments", does: "setAssignment", as: "", machine: reflected }
pure val repairRoute: Endpoint = { method: Post, path: "/api/local-inference/assignments/repair", does: "assignmentsRepaired", as: "", machine: reflected }
pure val activateRoute: Endpoint = { method: Post, path: "/api/local-inference/active", does: "activateModel", as: "", machine: reflected }
pure val deactivateRoute: Endpoint = { method: Delete, path: "/api/local-inference/active", does: "deactivateModel", as: "", machine: reflected }
pure val uninstallRoute: Endpoint = { method: Delete, path: "/api/local-inference/installed/{modelId}", does: "uninstallModel", as: "", machine: reflected }
```
