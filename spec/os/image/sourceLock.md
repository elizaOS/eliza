# Device source lock

The os package pins each device profile's platform source in
`aosp/aosp.lock.json`: the manifest revision, every project revision, every
recorded local change and ignored input, and for a physical device the
generated vendor files, the stock factory archive and the vendor API level
its kept vendor partition declares. The operator syncs and patches the
checkout out of band. Eliza only reads the checkout and the archive and
returns a verdict; it never repairs, rewrites or syncs them. Product
composition (`image/product.md`) and listener staging (`image/listener.md`)
build only on a matched verdict.

The shell (`src/image/source-lock.vibe`) reads the facts with `git` and
`repo` read-only and hashes files; this spec decides what they mean.

## Story: Build only from the source I pinned

> As a product maker, I want my image built only from the platform source,
> factory archive and reviewed patches the os package pinned for my device,
> so that a drifted checkout, an unreviewed change or a mismatched vendor
> never reaches a build.

### A verdict is Match only when the checkout shows no problem against its lock

The shell reports the manifest revision (a dirty manifest checkout or an
unlisted local manifest reads as a different one), the revision of each locked project
in lock order, every changed file and every ignored input of those projects,
and the generated vendor inventory, each file with its digest, sorted. Every
project revision must equal its lock entry, every changed file must be a
recorded override or the postimage of an admitted patch, every override must
be present with its bytes, and the ignored and generated inventories must
equal the lock's. The verdict is Mismatch exactly when a problem remains,
and the shell reports every problem `problemsOf` lists, not only the first.

```quint
type DeviceSource = PhysicalDevice({ archive: str, archiveSize: int, vendorApiLevel: int }) | VirtualDevice
type Project = { path: str, revision: str }
type SourceFile = { project: str, path: str, digest: str }
type SourceChange = ChangedFile({ file: SourceFile }) | DeletedFile({ project: str, path: str }) | ChangedKind({ project: str, path: str }) | ChangedGitlink({ project: str, path: str })
type ManifestFile = { path: str, digest: str }
type IgnoredTree = { project: str, files: int, digest: str }
type PatchFile = { path: str, pre: str, post: str }
type PatchEnvelope = { name: str, project: str, revision: str, baseline: str, files: List[PatchFile], manifestSha256: str }
type SourceLock = { name: str, digest: str, device: DeviceSource, developmentOnly: bool, manifest: str, manifestConfiguration: List[ManifestFile], projects: List[Project], overrides: List[SourceFile], ignored: List[IgnoredTree], generated: List[SourceFile], targets: List[str] }
type SourceFacts = { manifest: str, manifestClean: bool, manifestConfiguration: List[ManifestFile], indexVisible: bool, projects: List[Project], changes: List[SourceChange], indexChanges: List[SourceChange], ignored: List[IgnoredTree], generated: List[SourceFile], heads: List[SourceFile], archive: str, archiveBytes: int, boardApi: int, vintfApi: int }
type Problem = ManifestDiffers | ManifestConfigurationDiffers | HiddenIndexEntries | RevisionDiffers | SourceChangeDiffers | GeneratedDiffers | ArchiveDiffers | BoardApiDiffers | VintfApiDiffers | PatchRefused
type Verdict = Unverified | Match | Mismatch
type BuildPurpose = Development | Production
type ProductName = { brand: str, target: str }
type Admission = { brand: str, product: ProductName, purpose: BuildPurpose }
type SourceVerdict = { checkout: int, verified: int, verdict: Verdict, lock: SourceLock, read: SourceFacts, patches: List[PatchEnvelope], admitted: List[Admission] }

pure val noLock: SourceLock = { name: "", digest: "", device: VirtualDevice, developmentOnly: true, manifest: "", manifestConfiguration: List(), projects: List(), overrides: List(), ignored: List(), generated: List(), targets: List() }
pure val noFacts: SourceFacts = { manifest: "", manifestClean: true, manifestConfiguration: List(), indexVisible: true, projects: List(), changes: List(), indexChanges: List(), ignored: List(), generated: List(), heads: List(), archive: "", archiveBytes: 0, boardApi: 0, vintfApi: 0 }
pure val initial: SourceVerdict = { checkout: 1, verified: 0, verdict: Unverified, lock: noLock, read: noFacts, patches: List(), admitted: List() }

pure def problemIf(found: bool, p: Problem): List[Problem] = if (found) List(p) else List()
pure def expectedChange(lock: SourceLock, patches: List[PatchEnvelope], c: SourceChange): bool =
  match c {
    | ChangedFile(observed) => observed.file.digest != "" and
      (lock.overrides.includes(observed.file) or patches.some(e => e.project == observed.file.project and e.files.some(f => f.path == observed.file.path and f.post == observed.file.digest)))
    | DeletedFile(_) => false
    | ChangedKind(_) => false
    | ChangedGitlink(_) => false
  }
pure def changesMatch(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): bool =
  facts.changes.every(c => expectedChange(lock, patches, c)) and facts.indexChanges.every(c => expectedChange(lock, patches, c)) and lock.overrides.every(o => facts.changes.includes(ChangedFile({ file: o }))) and facts.ignored == lock.ignored
pure def problemsOf(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): List[Problem] =
  problemIf(facts.manifest != lock.manifest or not(facts.manifestClean), ManifestDiffers)
    .concat(problemIf(facts.manifestConfiguration != lock.manifestConfiguration, ManifestConfigurationDiffers))
    .concat(problemIf(not(facts.indexVisible), HiddenIndexEntries))
    .concat(problemIf(facts.projects != lock.projects, RevisionDiffers))
    .concat(problemIf(not(changesMatch(lock, facts, patches)), SourceChangeDiffers))
    .concat(problemIf(facts.generated != lock.generated, GeneratedDiffers))
    .concat(stockVendorProblems(lock.device, facts))
    .concat(problemIf(not(patchesAdmitted(lock, facts, patches)), PatchRefused))
pure def lockWellFormed(lock: SourceLock): bool = {
  val device = lock.device
  lock.digest != "" and lock.manifest != "" and lock.projects.length() > 0 and lock.targets.length() > 0 and
  lock.manifestConfiguration.some(f => f.path == ".repo/manifest.xml" and f.digest != "") and
  lock.manifestConfiguration.some(f => f.path == ".repo/project.list" and f.digest != "") and
  lock.ignored.every(t => t.project != "" and t.files >= 0 and t.digest != "") and
  match device { | PhysicalDevice(d) => d.archive != "" and d.archiveSize > 0 and d.vendorApiLevel >= 100000 and d.vendorApiLevel <= 999999 and lock.generated.length() > 0 | VirtualDevice => true }
}

pure def canVerify(s: SourceVerdict, lock: SourceLock): bool = lockWellFormed(lock)
pure def verify(s: SourceVerdict, lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): SourceVerdict =
  { ...s, verified: s.checkout, verdict: if (problemsOf(lock, facts, patches) == List()) Match else Mismatch, lock: lock, read: facts, patches: patches, admitted: List() }

pure def alwaysMatchExactlyWithoutProblems(s: SourceVerdict): bool =
  s.verdict != Unverified implies (s.verdict == Match iff problemsOf(s.lock, s.read, s.patches) == List())

pure val configurationA: List[ManifestFile] = List({ path: ".repo/manifest.xml", digest: "manifestA" }, { path: ".repo/project.list", digest: "projectsA" })
pure val lockValues = {
  val physical: SourceLock = { name: "pixel10a", digest: "lockA", device: PhysicalDevice({ archive: "z1", archiveSize: 9, vendorApiLevel: 202604 }), developmentOnly: false, manifest: "m1", manifestConfiguration: configurationA,
    projects: List({ path: "frameworks/base", revision: "r1" }), overrides: List({ project: "frameworks/base", path: "o.mk", digest: "d1" }), ignored: List(),
    generated: List({ project: "vendor/google_devices", path: "manifest.xml", digest: "g1" }), targets: List("stallion") }
  Set(physical).union(Set({ ...physical, digest: "lockD", developmentOnly: true }))
    .union(Set({ ...noLock, name: "cuttlefish", digest: "lockV", developmentOnly: false, manifest: "m1", manifestConfiguration: configurationA, projects: List({ path: "device/google/cuttlefish", revision: "r1" }), targets: List("cf_x86_64_phone") }))
}
pure val factsValues = {
  val physical: SourceFacts = { manifest: "m1", manifestClean: true, manifestConfiguration: configurationA, indexVisible: true, projects: List({ path: "frameworks/base", revision: "r1" }), changes: List(ChangedFile({ file: { project: "frameworks/base", path: "o.mk", digest: "d1" } })), indexChanges: List(), ignored: List(),
    generated: List({ project: "vendor/google_devices", path: "manifest.xml", digest: "g1" }), heads: List(), archive: "z1", archiveBytes: 9, boardApi: 202604, vintfApi: 202604 }
  Set(physical).union(Set({ ...physical, projects: List({ path: "frameworks/base", revision: "r9" }) })).union(Set({ ...physical, boardApi: 202504 }))
    .union(Set({ ...physical, changes: physical.changes.append(ChangedFile({ file: { project: "frameworks/base", path: "Ui.java", digest: "post1" } })), heads: List({ project: "frameworks/base", path: "Ui.java", digest: "pre1" }) }))
    .union(Set({ ...physical, changes: physical.changes.append(DeletedFile({ project: "frameworks/base", path: "Removed.java" })) }))
    .union(Set({ ...noFacts, manifest: "m1", manifestConfiguration: configurationA, projects: List({ path: "device/google/cuttlefish", revision: "r1" }) }))
}
pure val patchesValues = {
  val reviewed: PatchEnvelope = { name: "chip", project: "frameworks/base", revision: "r1", baseline: "lockA", files: List({ path: "Ui.java", pre: "pre1", post: "post1" }), manifestSha256: "p1" }
  Set(List()).union(Set(List(reviewed))).union(Set(List({ ...reviewed, baseline: "lockOld" })))
}
pure def sometimesPhysicalSourceMatched(s: SourceVerdict): bool = s.verdict == Match and s.lock.generated.length() > 0 and s.patches == List()
pure def sometimesVirtualSourceMatched(s: SourceVerdict): bool = s.verdict == Match and s.lock.device == VirtualDevice
pure def sometimesRevisionDriftRefused(s: SourceVerdict): bool = s.verdict == Mismatch and problemsOf(s.lock, s.read, s.patches) == List(RevisionDiffers)
```

### Every observed platform project and manifest input is bound by the lock

The shell reads the complete actual `.repo/project.list`, then observes every
listed project's revision, including projects absent from the lock. It orders
known projects as the lock does and appends any extra paths; a missing, extra
or changed project prevents a match. The manifest configuration includes the
manifest file, project list and every local manifest with its actual digest.
A hidden, unresolved, assume-unchanged or skip-worktree index entry is a
separate refusal, never encoded as a fabricated revision or digest.

Every pinned entry is observed from its actual file handle or literal link
target, independently of Git's stat cache. Its committed kind and execute
bits are part of the [source entry contract](../build/sourceIntegrity.md):
a kind or mode mismatch is an explicit `ChangedKind` and always refuses,
even when content digests happen to match. A staged gitlink object-identity
change is a `ChangedGitlink`, also refused because a file override or patch
postimage does not approve a different child-repository pointer. Gitlinks remain opaque; a child
project listed by the manifest is separately observed as its own project.
The manifest checkout is observed in the same way; `manifestClean` records
its actual cleanliness, while `indexVisible` means only that index entries
were visible and resolved. An ignored extra file in that checkout is still
an extra manifest input; an ignore rule cannot make it clean. The staged index has its own typed change
inventory: every staged delta must be approved, but it cannot substitute
for a required override in the actual working files.

A tracked path that is missing is an explicit `DeletedFile`
observation. It always prevents a match and cannot satisfy a recorded
override or patch postimage. Other unreadable files remain I/O failures.
The empty patch preimage still means a deliberately reviewed new file;
it is not a deletion observation or a source-content digest.

Ignored inputs are recorded per project as the exact file count and digest
of its ordered file inventory, matching the source inventory's actual
`ignoredInputs` shape. A link contributes its raw target, and a regular file
its path, size and content digest; special entries are refused. A partial
profile without complete reviewed manifest and project pins cannot establish
full platform source integrity. Matching source is separate from building,
signing, runtime execution or device qualification.

```quint
pure def lawUnboundManifestNeverMatches(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): bool =
  (facts.manifestConfiguration != lock.manifestConfiguration or facts.projects != lock.projects or not(facts.manifestClean) or not(facts.indexVisible)) implies problemsOf(lock, facts, patches).length() > 0
pure def lawChangedIgnoredTreeNeverMatches(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): bool =
  facts.ignored != lock.ignored implies problemsOf(lock, facts, patches).includes(SourceChangeDiffers)
pure def lawDeletedTrackedSourceNeverMatches(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): bool =
  facts.changes.some(c => match c { | DeletedFile(d) => true | _ => false }) implies problemsOf(lock, facts, patches).includes(SourceChangeDiffers)
```

### A physical device matches only with its factory archive and the vendor API level its stock vendor declares

A physical product keeps the factory vendor partition. The factory archive's
digest and exact byte length must equal the lock's, and the lunch release's single
`RELEASE_BOARD_API_LEVEL` and the generated vendor VINTF sepolicy version
must both equal the lock's six-digit `vendorApiLevel`. The shell reads the release’s own board flag from
`build/release/flag_values/<release>/RELEASE_BOARD_API_LEVEL.textproto`.
When the file is absent, it reads the pinned AOSP release configuration and
its declared parents in order. A later parent with an explicit board value
takes precedence, and the release’s own assignment takes precedence over its
parents. The shell refuses unreadable or unsupported inheritance. It reads the
sepolicy version from
`vendor/google_devices/<codename>/vintf/vendor/manifest.xml`, each named
by a lowercase token. A mismatch is corrected in the release configuration
by the operator, never by rewriting the vendor manifest. A virtual device keeps no vendor partition and has none
of these checks.

```quint
pure def stockVendorProblems(device: DeviceSource, facts: SourceFacts): List[Problem] =
  match device {
    | PhysicalDevice(d) => problemIf(facts.archive != d.archive or facts.archiveBytes != d.archiveSize, ArchiveDiffers)
        .concat(problemIf(facts.boardApi != d.vendorApiLevel, BoardApiDiffers))
        .concat(problemIf(facts.vintfApi != d.vendorApiLevel, VintfApiDiffers))
    | VirtualDevice => List()
  }
pure def sometimesBoardApiRefused(s: SourceVerdict): bool = s.verdict == Mismatch and problemsOf(s.lock, s.read, s.patches) == List(BoardApiDiffers)
```

### A reviewed patch is admitted only when every file has its preimage at the pinned revision and its postimage in the checkout

A patch envelope `{name, project, revision, baseline, files, manifestSha256}`
is reviewed against one lock: its baseline is the lock's digest and its
project and revision are a locked project entry. Each listed file must read
its preimage at the project's `HEAD` (an empty digest for a new file) and
its postimage in the working tree. No patched file is also an override, and
no two envelopes patch the same file. The caller authenticates the patch
and manifest bytes; the verdict binds each admitted envelope by its
`manifestSha256`.

```quint
pure def patchAdmitted(lock: SourceLock, facts: SourceFacts, e: PatchEnvelope): bool =
  e.baseline == lock.digest and lock.projects.includes({ path: e.project, revision: e.revision }) and
  e.files.every(f => facts.heads.includes({ project: e.project, path: f.path, digest: f.pre }) and
    facts.changes.includes(ChangedFile({ file: { project: e.project, path: f.path, digest: f.post } })) and
    not(lock.overrides.some(o => o.project == e.project and o.path == f.path)))
pure def patchesDisjoint(patches: List[PatchEnvelope]): bool =
  patches.every(a => patches.every(b => a == b or a.project != b.project or not(a.files.some(f => b.files.some(g => g.path == f.path)))))
pure def patchesAdmitted(lock: SourceLock, facts: SourceFacts, patches: List[PatchEnvelope]): bool =
  patchesDisjoint(patches) and patches.every(e => patchAdmitted(lock, facts, e))
pure def sometimesPatchedSourceMatched(s: SourceVerdict): bool = s.verdict == Match and s.patches.length() > 0
pure def sometimesStalePatchRefused(s: SourceVerdict): bool = s.verdict == Mismatch and problemsOf(s.lock, s.read, s.patches) == List(PatchRefused)
```

### Only the operator's sync changes the checkout, and it retires the verdict and every admission

Verification and admission only read: the shell opens the checkout and the
archive read-only and has no write path to them. A sync by the operator
(seen as a new checkout generation) retires what was said about the bytes
before it, so a verdict always describes the checkout it read.

```quint
pure def canSync(s: SourceVerdict, checkout: int): bool = checkout > 0 and checkout != s.checkout
pure def sync(s: SourceVerdict, checkout: int): SourceVerdict =
  { ...s, checkout: checkout, verdict: Unverified, admitted: List() }
pure val checkoutValues = Set(1, 2)
pure def alwaysVerdictDescribesTheCheckoutItRead(s: SourceVerdict): bool =
  (s.verdict != Unverified implies s.verified == s.checkout) and (s.verdict == Unverified implies s.admitted == List())
pure def sometimesSyncRetiredVerdict(s: SourceVerdict): bool = s.verdict == Unverified and s.verified == 1 and s.checkout == 2
```

### A product is admitted only from a matched source, named for the descriptor brand and one of the profile's targets

A composition target is not looked up in a fixed product list. The shell
splits it at its first underscore into a brand token and a product suffix.
[Product composition](./product.md) maps the Pixel phone suffix `stallion_phone`
to the same source target as `stallion`. The Cuttlefish suffix is
`cf_x86_64_phone`. The parsed brand must equal the lowercased descriptor
brand, and the target must be one the profile lists.

```quint
pure def canAdmitProduct(s: SourceVerdict, brand: str, product: ProductName, purpose: BuildPurpose): bool =
  s.verdict == Match and brand != "" and product.brand == brand and s.lock.targets.includes(product.target) and
  (purpose == Production implies not(s.lock.developmentOnly))
pure def admitProduct(s: SourceVerdict, brand: str, product: ProductName, purpose: BuildPurpose): SourceVerdict =
  { ...s, admitted: s.admitted.append({ brand: brand, product: product, purpose: purpose }) }
pure val brandValues = Set("acme", "other")
pure val productValues = Set({ brand: "acme", target: "stallion" }, { brand: "acme", target: "cf_x86_64_phone" }, { brand: "other", target: "stallion" })
pure def alwaysAdmittedProductsMatchTheirSource(s: SourceVerdict): bool =
  s.admitted.every(a => s.verdict == Match and a.brand != "" and a.product.brand == a.brand and s.lock.targets.includes(a.product.target))
pure def sometimesVirtualProductAdmitted(s: SourceVerdict): bool = s.admitted.some(a => a.product.target == "cf_x86_64_phone")
```

### A development-only lock is refused for a production build

```quint
pure def alwaysProductionNeedsAReleaseLock(s: SourceVerdict): bool =
  s.admitted.every(a => a.purpose == Production implies not(s.lock.developmentOnly))
pure def sometimesProductionProductAdmitted(s: SourceVerdict): bool = s.admitted.some(a => a.purpose == Production)
pure def sometimesDevelopmentLockAdmittedForDevelopment(s: SourceVerdict): bool = s.lock.developmentOnly and s.admitted.length() > 0
```
