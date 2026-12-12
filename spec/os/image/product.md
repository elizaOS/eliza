# Product composition

A consumer composes its product from a descriptor it supplies over one of
the device profiles the os package pins: a Pixel 10a (`stallion`), Pixel 10
(`frankel`), or Pixel Tablet (`tangorpro`) kept on its stock factory vendor
partition, or the Cuttlefish x86_64 (`cf_x86_64_phone`) or arm64
(`cf_arm64_phone`) phone. The os package names no product and ships no default
identity. The writer is `composeProduct` and `enrollUpdater` in
`src/image/compose-product.vibe`, exported from `@elizaos/os`; the
sources are develop's `pixel10a-product.ts`, `pixel10a-brand-assets.mjs`,
`cuttlefish-product.mjs`, `system-updater-staging.mjs`,
`build-bootanimation.ts` and the brand-config schema.

The shell parses the descriptor (schema 1) and checks the syntax of every
name in it (`syntaxValid`: vendor directory and product name tokens, package
and module names, model, brand and manufacturer text, release configuration,
Pixel config MIME type), counts its unset or placeholder values, lowercases
the brand into the token the [source lock](./sourceLock.md) admits, reads
which outputs already exist, and reads the product makefiles and the boot
animation archive. It verifies the checkout the request names against the
profile it names, reads whether the output lies inside that checkout, and
builds on that fresh verdict once it admitted this product, a launcher staged by
[launcher staging](./staging.md), and the clock requirement of
[image provisioning](./provisioning.md). Composition is
staging output: only a boot of the built image shows what the device does.

## Story: Compose my product from a pinned device profile

> As a product maker, I want to compose my branded image from a descriptor
> over a device profile the os package pinned, so that it serves any product
> without knowing mine, never overwrites what is there, and nothing
> half-configured or unreviewed reaches a production build.

### A product targets a pinned Pixel (10a, 10, or Tablet) or Cuttlefish (x86_64 or arm64) profile, from the source profile pinned for it and a source verdict that admitted it

The device profile is a variant, so Pixel-only fields (the hardware config
identity) and Cuttlefish-only fields (host packages and platform
certificate) cannot be mixed. Optional `characteristics` (`phone` or `tablet`)
and `productProperties` (`key=value` entries) are syntax-checked by the shell.
A descriptor that is not schema 1 or fails the syntax check is refused, and so
is one whose source profile is not the one pinned for its device. The source
verdict must come from the profile pinned for the descriptor, a physical
device's lock for a Pixel and a virtual one for Cuttlefish, over the checkout
that holds the output, and must have admitted this brand token, the profile's
lock target and the build purpose; the source lock refuses a brand mismatch
and a development-only lock for production. A Pixel product named with its
form-factor alias (`<brand>_stallion_phone`, `<brand>_frankel_phone`, or
`<brand>_tangorpro_tablet`) maps to its codename source target (`stallion`,
`frankel`, or `tangorpro`). The product name is kept in its makefile and lunch
choices. Other suffixes and the brand parsed from the name keep their original
values.

```quint
import apk.* from "./apk"
import sourceLock as V from "./sourceLock"
import staging as St from "./staging"
import provisioning as Pv from "./provisioning"
type PixelConfig = { moduleName: str, packageName: str, mimeType: str }
type PixelTarget = Pixel10a | Pixel10 | PixelTablet
type CuttlefishArch = CuttlefishX86_64 | CuttlefishArm64
type ProductCharacteristics = DefaultCharacteristics | PhoneCharacteristics | TabletCharacteristics
type HostPackage = { name: str, version: str, sha256: Digest }
type DeviceProfile = PixelProfile({ pixelTarget: PixelTarget, pixelConfig: PixelConfig }) | CuttlefishProfile({ arch: CuttlefishArch, hostPackages: List[HostPackage], platformCertificate: Digest })
type ListenerChoice = NoListener | WithListener({ moduleName: str, packageName: str })
type BootAnimation = StockBootAnimation | PinnedBootAnimation({ sha256: Digest })
type ProductDescriptor = { schemaVersion: int, syntaxValid: bool, placeholderFields: int, device: DeviceProfile, sourceProfile: str, vendorDirectory: str,
  productName: str, model: str, brand: str, manufacturer: str, releaseConfig: str, launcherModule: str, launcherPackage: str, listener: ListenerChoice,
  systemUpdater: bool, firstRun: bool, bootAnimation: BootAnimation, characteristics: ProductCharacteristics, productProperties: List[str] }
type CompositionProblem = DescriptorInvalid | SourceProfileNotPinned | SourceNotAdmitted | LauncherDiffers | LauncherOnSystemPartition | PixelConfigCollides
  | OutputExists | BuildSettingsChanged | BootAnimationDiffers | ClockNamedTwice | UpdaterNotReviewed | PlaceholderInProduction | CuttlefishHostUnpinned
pure def isPixel(d: ProductDescriptor): bool = { val device = d.device
  match device { | PixelProfile(p) => true | CuttlefishProfile(c) => false } }
pure def pixelTargetProfile(t: PixelTarget): str = match t { | Pixel10a => "pixel10a" | Pixel10 => "pixel10" | PixelTablet => "pixel_tablet" }
pure def pixelTargetCodename(t: PixelTarget): str = match t { | Pixel10a => "stallion" | Pixel10 => "frankel" | PixelTablet => "tangorpro" }
pure def pixelTargetAlias(t: PixelTarget): str = match t { | Pixel10a => "stallion_phone" | Pixel10 => "frankel_phone" | PixelTablet => "tangorpro_tablet" }
pure def cuttlefishLockTarget(a: CuttlefishArch): str = match a { | CuttlefishX86_64 => "cf_x86_64_phone" | CuttlefishArm64 => "cf_arm64_phone" }
pure def cuttlefishDeviceName(a: CuttlefishArch): str = match a { | CuttlefishX86_64 => "vsoc_x86_64_only" | CuttlefishArm64 => "vsoc_arm64" }
pure def pinnedSourceProfile(d: ProductDescriptor): str = { val device = d.device
  match device { | PixelProfile(p) => pixelTargetProfile(p.pixelTarget) | CuttlefishProfile(c) => "cuttlefish" } }
pure def lockTarget(d: ProductDescriptor): str = { val device = d.device
  match device { | PixelProfile(p) => pixelTargetCodename(p.pixelTarget) | CuttlefishProfile(c) => cuttlefishLockTarget(c.arch) } }
pure def pixelDeviceAlias(d: ProductDescriptor): str = { val device = d.device
  match device { | PixelProfile(p) => pixelTargetAlias(p.pixelTarget) | CuttlefishProfile(c) => "" } }
pure def sourceProduct(d: ProductDescriptor, name: V::ProductName): V::ProductName =
  if (isPixel(d) and name.target == pixelDeviceAlias(d)) { ...name, target: lockTarget(d) } else name
pure def lawOnlyThePixelPhoneNameChangesItsSourceTarget(d: ProductDescriptor, name: V::ProductName): bool =
  sourceProduct(d, name).brand == name.brand and
  (if (isPixel(d) and name.target == pixelDeviceAlias(d)) sourceProduct(d, name).target == lockTarget(d)
   else sourceProduct(d, name) == name)
pure def deviceName(d: ProductDescriptor): str = { val device = d.device
  match device { | PixelProfile(p) => pixelTargetCodename(p.pixelTarget) | CuttlefishProfile(c) => cuttlefishDeviceName(c.arch) } }
pure def refuseWhen(found: bool, problem: CompositionProblem): Set[CompositionProblem] = if (found) Set(problem) else Set()
pure def sourceAdmits(c: CompositionCall): bool = c.source.verdict == V::Match and c.outputInCheckout and
  c.source.lock.name == pinnedSourceProfile(c.descriptor) and (isPixel(c.descriptor) iff (c.source.lock.device != V::VirtualDevice)) and
  c.source.admitted.includes({ brand: c.brandToken, product: { brand: c.brandToken, target: lockTarget(c.descriptor) }, purpose: c.purpose })
pure def sourceProblems(c: CompositionCall): Set[CompositionProblem] =
  refuseWhen(c.descriptor.schemaVersion != 1 or not(c.descriptor.syntaxValid), DescriptorInvalid)
    .union(refuseWhen(c.descriptor.sourceProfile != pinnedSourceProfile(c.descriptor), SourceProfileNotPinned))
    .union(refuseWhen(not(sourceAdmits(c)), SourceNotAdmitted))
pure def lawOnlyAnAdmittedPinnedSourceComposes(c: CompositionCall): bool = compositionAdmitted(c) implies
  (c.descriptor.sourceProfile == pinnedSourceProfile(c.descriptor) and c.source.lock.name == pinnedSourceProfile(c.descriptor) and c.outputInCheckout and
    (isPixel(c.descriptor) iff (c.source.lock.device != V::VirtualDevice)) and c.source.verdict == V::Match and c.source.admitted.some(a => a.product.target == lockTarget(c.descriptor)))
pure def lawProductionNeedsAReleaseLock(c: CompositionCall): bool =
  (compositionAdmitted(c) and c.purpose == V::Production and V::alwaysProductionNeedsAReleaseLock(c.source)) implies not(c.source.lock.developmentOnly)
```

### The product's launcher is the staged launcher, and on a Pixel it stays off the system partition and apart from the hardware config identity

The staged launcher must be one [launcher staging](./staging.md) accepts as
valid, with the module and package names the descriptor gives. On a Pixel,
a launcher on the system partition is refused, and neither the launcher nor
the listener may share the hardware config's module or package name.

```quint
pure def launcherProblems(c: CompositionCall): Set[CompositionProblem] = {
  val d = c.descriptor
  val l = c.launcher
  val device = d.device
  val collides = match device {
    | PixelProfile(p) => p.pixelConfig.moduleName == d.launcherModule or p.pixelConfig.packageName == d.launcherPackage or listenerNamed(d.listener, p.pixelConfig)
    | CuttlefishProfile(x) => false }
  refuseWhen(not(St::descriptorValid(l)) or l.moduleName != d.launcherModule or l.packageName != d.launcherPackage, LauncherDiffers)
    .union(refuseWhen(isPixel(d) and l.partition == St::SystemPartition, LauncherOnSystemPartition)).union(refuseWhen(collides, PixelConfigCollides))
}
pure def listenerNamed(listener: ListenerChoice, config: PixelConfig): bool =
  match listener { | WithListener(w) => w.moduleName == config.moduleName or w.packageName == config.packageName | NoListener => false }
pure def lawPixelLauncherIsTheStagedOneOffSystem(c: CompositionCall): bool = (compositionAdmitted(c) and isPixel(c.descriptor)) implies
  (c.launcher.partition == St::ProductPartition and c.launcher.packageName == c.descriptor.launcherPackage and St::descriptorValid(c.launcher))
```

### Composition never overwrites the product list, the product makefile, the device templates, the brand assets, the record, the updater or first-run sources

The outputs are `AndroidProducts.mk`, `<product>.mk`, `<device>/` (`stallion/`,
`frankel/`, or `tangorpro/` on Pixel; Cuttlefish inherits the stock device
tree), `brand/`, `physical-product.json`, and `system-updater/` and `first-run/`
when the descriptor includes them. If an output exists at preflight, the shell
refuses the composition before writing. Each publication also requires a
vacant destination so it cannot replace an output created during the run.

```quint
type CompositionOutput = ProductList | ProductMakefile | DeviceTemplates | BrandAssets | CompositionRecord | SystemUpdaterSources | FirstRunSources
pure def outputsOf(d: ProductDescriptor): List[CompositionOutput] =
  List(ProductList, ProductMakefile, BrandAssets, CompositionRecord).concat(if (isPixel(d)) List(DeviceTemplates) else List())
    .concat(if (d.systemUpdater) List(SystemUpdaterSources) else List()).concat(if (d.firstRun) List(FirstRunSources) else List())
pure def lawNothingIsOverwritten(c: CompositionCall): bool = compositionAdmitted(c) implies outputsOf(c.descriptor).every(o => not(c.existing.includes(o)))
```

### The lunch choices are the product with its release configuration as userdebug and user, and production builds user

Every other purpose builds userdebug.

```quint
type BuildVariant = UserDebugBuild | UserBuild
type LunchChoice = { product: str, release: str, variant: BuildVariant }
pure def lunchChoices(d: ProductDescriptor): List[LunchChoice] =
  List({ product: d.productName, release: d.releaseConfig, variant: UserDebugBuild }, { product: d.productName, release: d.releaseConfig, variant: UserBuild })
pure def lunchFor(d: ProductDescriptor, purpose: V::BuildPurpose): LunchChoice =
  { product: d.productName, release: d.releaseConfig, variant: if (purpose == V::Production) UserBuild else UserDebugBuild }
pure def lawEveryBuildIsALunchChoiceAndProductionIsUser(d: ProductDescriptor, purpose: V::BuildPurpose): bool =
  lunchChoices(d).includes(lunchFor(d, purpose)) and ((lunchFor(d, purpose).variant == UserBuild) iff (purpose == V::Production))
```

### The composed product keeps the stock kernel, Virtual A/B with lz4 snapshots, enforcing SELinux with neverallows checked, and DeskClock required once

The shell reads literal platform-setting assignments and the
`androidboot.selinux` flag in the staged `.mk` files and the consumer
makefiles reached from the inherited launcher and contribution. This scan
also reads declarations inside conditionals. Composition refuses a build
when the settings read by this check differ from the required values.

Only reachable consumer makefiles count toward the DeskClock requirement.
Consumer paths refer to the staged vendor overlay relative to the AOSP root.
The staged listener also uses a file-relative `include`. A missing optional
include contributes nothing. Inheritance is unconditional and assignment names
are literal. Reachable `PRODUCT_PACKAGES +=` declarations append literal module
names. DeskClock is
declared unconditionally and without a bitness suffix. A prepared contribution
declares it in its inherited `product.mk`. Composition adds DeskClock if it is
absent and refuses duplicate active entries, including entries on the same line.

```quint
type KernelChoice = StockKernel | CustomKernel
type SnapshotCompression = Lz4Snapshots | OtherSnapshots | NoVirtualAb
type SelinuxMode = SelinuxEnforcing | SelinuxPermissive
type NeverallowCheck = NeverallowsChecked | NeverallowsIgnored
type BuildSettings = { kernel: KernelChoice, snapshots: SnapshotCompression, selinux: SelinuxMode, neverallows: NeverallowCheck }
pure val requiredSettings: BuildSettings = { kernel: StockKernel, snapshots: Lz4Snapshots, selinux: SelinuxEnforcing, neverallows: NeverallowsChecked }
pure def settingsProblems(c: CompositionCall): Set[CompositionProblem] =
  refuseWhen(c.settings != requiredSettings, BuildSettingsChanged).union(refuseWhen(Pv::clockRequirement(c.clockLines) == Pv::ClockNamedTwice, ClockNamedTwice))
pure def lawComposedProductKeepsPlatformSecurity(c: CompositionCall): bool = compositionAdmitted(c) implies
  (c.settings.selinux == SelinuxEnforcing and c.settings.neverallows == NeverallowsChecked and c.settings.kernel == StockKernel and c.settings.snapshots == Lz4Snapshots)
```

### The boot animation is the stock one, or exactly the pinned archive of stored entries with a root desc.txt and a frame in every part

A frame set is packed into an archive first; the archive's digest is what
must equal the pin.

```quint
type BootArchive = NoBootArchive | BootArchiveRead({ sha256: Digest, storedOnly: bool, descAtRoot: bool, framesInEveryPart: bool })
pure def bootAnimationAdmitted(pin: BootAnimation, archive: BootArchive): bool = match pin {
  | StockBootAnimation => archive == NoBootArchive
  | PinnedBootAnimation(p) => match archive {
      | BootArchiveRead(a) => digestsMatch(a.sha256, p.sha256) and a.storedOnly and a.descAtRoot and a.framesInEveryPart
      | NoBootArchive => false } }
pure def lawStagedBootAnimationIsThePinnedBytes(c: CompositionCall): bool = {
  val archive = c.bootArchive
  compositionAdmitted(c) implies match archive { | BootArchiveRead(a) => c.descriptor.bootAnimation == PinnedBootAnimation({ sha256: a.sha256 }) and isDigest(a.sha256) | NoBootArchive => c.descriptor.bootAnimation == StockBootAnimation }
}
```

### A production composition has no unset or placeholder field, and a production Cuttlefish product pins its host packages and platform certificate

A pinned Cuttlefish product lists at least one host package, each with a
name, a version and a digest, and gives its platform certificate as a
digest. A development composition is not held to either check.

```quint
pure def hostPinned(h: HostPackage): bool = h.name != "" and h.version != "" and isDigest(h.sha256)
pure def productionProblems(c: CompositionCall): Set[CompositionProblem] = {
  val device = c.descriptor.device
  val hostUnpinned = match device { | CuttlefishProfile(x) => x.hostPackages.length() == 0 or not(x.hostPackages.every(h => hostPinned(h))) or not(isDigest(x.platformCertificate)) | PixelProfile(p) => false }
  if (c.purpose == V::Production) refuseWhen(c.descriptor.placeholderFields > 0, PlaceholderInProduction).union(refuseWhen(hostUnpinned, CuttlefishHostUnpinned)) else Set()
}
pure def lawPlaceholderNeverReachesProduction(c: CompositionCall): bool = (c.purpose == V::Production and c.descriptor.placeholderFields > 0) implies not(compositionAdmitted(c))
```

### A composition is admitted only when no check above refuses it, and a refusal names every problem

When the inputs can be read and the staged launcher is eligible for the
requested build purpose, the refusal lists every failed composition check.
An unreadable input or an ineligible staging record is reported at the
point the shell finds it.

```quint
type CompositionCall = { descriptor: ProductDescriptor, purpose: V::BuildPurpose, brandToken: str, source: V::SourceVerdict, launcher: St::LauncherDescriptor,
  existing: List[CompositionOutput], settings: BuildSettings, bootArchive: BootArchive, clockLines: int, updater: UpdaterSource, outputInCheckout: bool }
pure def compositionProblems(c: CompositionCall): Set[CompositionProblem] =
  sourceProblems(c).union(launcherProblems(c)).union(settingsProblems(c)).union(productionProblems(c))
    .union(refuseWhen(outputsOf(c.descriptor).some(o => c.existing.includes(o)), OutputExists))
    .union(refuseWhen(not(bootAnimationAdmitted(c.descriptor.bootAnimation, c.bootArchive)), BootAnimationDiffers))
    .union(refuseWhen(c.descriptor.systemUpdater and c.updater != ReviewedDisabledUpdater, UpdaterNotReviewed))
pure def compositionAdmitted(c: CompositionCall): bool = compositionProblems(c).size() == 0
pure val acmePixel: ProductDescriptor = { schemaVersion: 1, syntaxValid: true, placeholderFields: 0,
  device: PixelProfile({ pixelTarget: Pixel10a, pixelConfig: { moduleName: "AcmeConfig", packageName: "com.acme.config", mimeType: "vnd.android.cursor.dir/vnd.acme.flags" } }),
  sourceProfile: "pixel10a", vendorDirectory: "acme", productName: "acme_stallion", model: "Acme", brand: "Acme", manufacturer: "Acme", releaseConfig: "bp4a",
  launcherModule: "AcmeHome", launcherPackage: "com.acme.home", listener: NoListener, systemUpdater: true, firstRun: true, bootAnimation: StockBootAnimation,
  characteristics: DefaultCharacteristics, productProperties: List() }
pure val acmePixel10: ProductDescriptor = { ...acmePixel,
  device: PixelProfile({ pixelTarget: Pixel10, pixelConfig: { moduleName: "AcmeConfig", packageName: "com.acme.config", mimeType: "vnd.android.cursor.dir/vnd.acme.flags" } }),
  sourceProfile: "pixel10", productName: "acme_frankel" }
pure val acmePixelTablet: ProductDescriptor = { ...acmePixel,
  device: PixelProfile({ pixelTarget: PixelTablet, pixelConfig: { moduleName: "AcmeConfig", packageName: "com.acme.config", mimeType: "vnd.android.cursor.dir/vnd.acme.flags" } }),
  sourceProfile: "pixel_tablet", productName: "acme_tangorpro", characteristics: TabletCharacteristics }
pure val acmeCuttlefish: ProductDescriptor = { ...acmePixel, sourceProfile: "cuttlefish", productName: "acme_cf_x86_64_phone", systemUpdater: false, firstRun: false,
  device: CuttlefishProfile({ arch: CuttlefishX86_64, hostPackages: List({ name: "cuttlefish-base", version: "1.0", sha256: Sha256({ hex: "h1" }) }), platformCertificate: Sha256({ hex: "p1" }) }) }
pure val acmeCuttlefishArm64: ProductDescriptor = { ...acmeCuttlefish, productName: "acme_cf_arm64_phone",
  device: CuttlefishProfile({ arch: CuttlefishArm64, hostPackages: List({ name: "cuttlefish-base", version: "1.0", sha256: Sha256({ hex: "h1" }) }), platformCertificate: Sha256({ hex: "p1" }) }) }
pure val acmeSource: V::SourceVerdict = { ...V::initial, verified: 1, verdict: V::Match,
  lock: { ...V::noLock, name: "pixel10a", digest: "lockA", device: V::PhysicalDevice({ archive: "z1", archiveSize: 9, vendorApiLevel: 202604 }), developmentOnly: false, targets: List("stallion") },
  admitted: List({ brand: "acme", product: { brand: "acme", target: "stallion" }, purpose: V::Production }) }
pure val acmeCuttlefishSource: V::SourceVerdict = { ...acmeSource, lock: { ...V::noLock, name: "cuttlefish", digest: "lockV", developmentOnly: false, targets: List("cf_x86_64_phone") },
  admitted: List({ brand: "acme", product: { brand: "acme", target: "cf_x86_64_phone" }, purpose: V::Production }) }
pure val acmeLauncher: St::LauncherDescriptor = { ...St::noCall.descriptor, schemaVersion: 1, brandValid: true, moduleNameValid: true, moduleName: "AcmeHome",
  packageName: "com.acme.home", apkSha256: Sha256({ hex: "a1" }), certificate: Sha256({ hex: "c1" }) }
pure val pixelCall: CompositionCall = { descriptor: acmePixel, purpose: V::Production, brandToken: "acme", source: acmeSource, launcher: acmeLauncher,
  existing: List(), settings: requiredSettings, bootArchive: NoBootArchive, clockLines: 1, updater: ReviewedDisabledUpdater, outputInCheckout: true }
pure val cuttlefishCall: CompositionCall = { ...pixelCall, descriptor: acmeCuttlefish, source: acmeCuttlefishSource }
pure val cValues = Set(pixelCall, cuttlefishCall, { ...pixelCall, purpose: V::Development },
  { ...pixelCall, outputInCheckout: false }, { ...pixelCall, source: acmeCuttlefishSource }, { ...cuttlefishCall, source: acmeSource },
  { ...pixelCall, source: { ...acmeSource, lock: { ...acmeSource.lock, device: V::VirtualDevice } } },
  { ...pixelCall, descriptor: { ...acmePixel, placeholderFields: 1 } }, { ...pixelCall, descriptor: { ...acmeCuttlefish, sourceProfile: "pixel10a" } },
  { ...pixelCall, brandToken: "other" }, { ...pixelCall, source: { ...acmeSource, verdict: V::Mismatch } }, { ...pixelCall, launcher: { ...acmeLauncher, partition: St::SystemPartition } },
  { ...pixelCall, existing: List(ProductMakefile) }, { ...cuttlefishCall, existing: List(DeviceTemplates) },
  { ...pixelCall, settings: { ...requiredSettings, selinux: SelinuxPermissive } }, { ...pixelCall, clockLines: 2 }, { ...pixelCall, updater: EnabledUpdater },
  { ...pixelCall, descriptor: { ...acmePixel, bootAnimation: PinnedBootAnimation({ sha256: Sha256({ hex: "b1" }) }) },
    bootArchive: BootArchiveRead({ sha256: Sha256({ hex: "b1" }), storedOnly: true, descAtRoot: true, framesInEveryPart: true }) },
  { ...pixelCall, bootArchive: BootArchiveRead({ sha256: Sha256({ hex: "b1" }), storedOnly: true, descAtRoot: true, framesInEveryPart: true }) },
  { ...cuttlefishCall, descriptor: { ...acmeCuttlefish, device: CuttlefishProfile({ arch: CuttlefishX86_64, hostPackages: List(), platformCertificate: NotADigest }) } })
```

### The composition record binds every staged artifact to the descriptor digest and claims staging only

The record (`physical-product.json`) names the lunch choice, the purpose
and each staged artifact with the descriptor digest it was staged from. It
never claims an image built, signed, booted, qualified or accepted: a
reader refuses a record that does, and a set mixing two descriptors.

```quint
type RecordClaim = ProductStaged | ImageBuilt | ImageSigned | ReleaseQualified | DeviceAccepted
type StagedArtifact = { path: str, descriptorDigest: Digest }
pure def recordAdmitted(descriptorDigest: Digest, artifacts: List[StagedArtifact], claims: Set[RecordClaim]): bool =
  isDigest(descriptorDigest) and artifacts.every(a => digestsMatch(a.descriptorDigest, descriptorDigest)) and claims.subseteq(Set(ProductStaged)) and claims.contains(ProductStaged)
pure val artifactsValues = Set(List(), List({ path: "launcher", descriptorDigest: Sha256({ hex: "d1" }) }),
  List({ path: "launcher", descriptorDigest: Sha256({ hex: "d1" }) }, { path: "listener", descriptorDigest: Sha256({ hex: "d2" }) }), List({ path: "updater", descriptorDigest: NotADigest }))
pure val descriptorDigestValues = Set(NotADigest, Sha256({ hex: "d1" }), Sha256({ hex: "d2" }))
pure val claimsValues = Set(Set(ProductStaged), Set(ProductStaged, ImageBuilt), Set(ProductStaged, DeviceAccepted), Set())
pure def lawMixedOrUnboundArtifactsAreRefused(descriptorDigest: Digest, artifacts: List[StagedArtifact], claims: Set[RecordClaim]): bool =
  artifacts.some(a => not(digestsMatch(a.descriptorDigest, descriptorDigest))) implies not(recordAdmitted(descriptorDigest, artifacts, claims))
pure def lawRecordIsNeverBootEvidence(descriptorDigest: Digest, artifacts: List[StagedArtifact], claims: Set[RecordClaim]): bool = recordAdmitted(descriptorDigest, artifacts, claims) implies
  not(claims.contains(ImageBuilt) or claims.contains(ImageSigned) or claims.contains(ReleaseQualified) or claims.contains(DeviceAccepted))
```

## Story: Enroll my product's update channel

> As a product maker, I want my image's system updater pointed at my own
> update channel only by a reviewed enrollment I run on purpose, so that a
> staged updater is inert until then and never trusts a host or certificate
> my channel does not name.

### The shared updater is staged only from its reviewed sources, with updates disabled

The shell reads `os_update_enabled` from the source configuration and
hashes the sorted inventory of source paths and file digests against the
package's reviewed digest. A configuration that enables updates is
`EnabledUpdater`. A different inventory is `ChangedUpdater`.

```quint
type UpdaterSource = ReviewedDisabledUpdater | ChangedUpdater | EnabledUpdater
pure def lawEnabledOrChangedUpdaterIsNeverStaged(c: CompositionCall): bool =
  (compositionAdmitted(c) and c.descriptor.systemUpdater) implies c.updater == ReviewedDisabledUpdater
```

### A later dated OS image carries a newer updater package

A product builder can supply the UTC build date used by Android for the image.
The updater's package version is the elapsed whole seconds since January 1,
2020 UTC. The first accepted code is 38, above the historical platform code.
The largest is Android's signed integer limit. A dated build outside these
bounds is refused. Owners who updated the built-in app through Android Files
can then receive the newer system copy when a later image boots.

```quint
pure def orderedUpdaterVersion(dateUtc: int): int = {
  val code = dateUtc - 1577836800
  if (code > 37 and code <= 2147483647) code else 0
}
pure def lawLaterDatedUpdatersSupersedeEarlierPackages(earlier: int, later: int): bool =
  (earlier < later and orderedUpdaterVersion(earlier) > 0 and orderedUpdaterVersion(later) > 0) implies
    orderedUpdaterVersion(earlier) < orderedUpdaterVersion(later)
```

### An enrollment enables updates from an HTTPS manifest on a listed host, for this product and device, under the channel's OTA certificate

The host list is not empty and names no host twice. The product is the descriptor's, and the
device is the target device codename (`stallion`, `frankel`, or `tangorpro` for Pixel;
`vsoc_x86_64_only` or `vsoc_arm64` for Cuttlefish). The
OTA certificate is both the one the channel names and the one read from the
consumer's public certificate.

```quint
type ManifestUrl = { scheme: str, host: str }
type Enrollment = { manifestUrl: ManifestUrl, hosts: List[str], product: str, device: str, otaCertificate: Digest }
type EnrollmentProblem = ManifestNotHttps | HostsEmptyOrRepeated | ManifestHostNotListed | ProductDiffers | DeviceDiffers | CertificateNotTheChannels
pure def enrollmentRefusal(found: bool, problem: EnrollmentProblem): Set[EnrollmentProblem] = if (found) Set(problem) else Set()
pure def enrollmentProblems(e: Enrollment, d: ProductDescriptor, channelCertificate: Digest, certificateRead: Digest): Set[EnrollmentProblem] =
  enrollmentRefusal(e.manifestUrl.scheme != "https", ManifestNotHttps).union(enrollmentRefusal(e.hosts.length() == 0 or not(St::distinctNames(e.hosts)), HostsEmptyOrRepeated))
    .union(enrollmentRefusal(not(e.hosts.includes(e.manifestUrl.host)), ManifestHostNotListed)).union(enrollmentRefusal(e.product != d.productName, ProductDiffers))
    .union(enrollmentRefusal(e.device != deviceName(d), DeviceDiffers))
    .union(enrollmentRefusal(not(digestsMatch(e.otaCertificate, channelCertificate) and digestsMatch(e.otaCertificate, certificateRead)), CertificateNotTheChannels))
pure val acmeEnrollment: Enrollment = { manifestUrl: { scheme: "https", host: "updates.acme.test" }, hosts: List("updates.acme.test"), product: "acme_stallion",
  device: "stallion", otaCertificate: Sha256({ hex: "o1" }) }
pure val eValues = Set(acmeEnrollment, { ...acmeEnrollment, manifestUrl: { scheme: "http", host: "updates.acme.test" } }, { ...acmeEnrollment, hosts: List() },
  { ...acmeEnrollment, hosts: List("cdn.acme.test") }, { ...acmeEnrollment, device: "vsoc_x86_64_only" }, { ...acmeEnrollment, otaCertificate: Sha256({ hex: "o2" }) })
pure val dValues = Set(acmePixel, acmePixel10, acmePixelTablet, acmeCuttlefish, acmeCuttlefishArm64)
pure val nameValues = V::productValues.union(Set({ brand: "acme", target: "stallion_phone" },
  { brand: "acme", target: "frankel_phone" }, { brand: "acme", target: "tangorpro_tablet" },
  { brand: "other", target: "stallion_phone" }, { brand: "acme", target: "stallion_phone_phone" }))
pure val channelCertificateValues = Set(Sha256({ hex: "o1" }), NotADigest)
pure val certificateReadValues = Set(Sha256({ hex: "o1" }), Sha256({ hex: "o2" }))
pure def lawEnrollmentTrustsOnlyTheChannel(e: Enrollment, d: ProductDescriptor, channelCertificate: Digest, certificateRead: Digest): bool =
  enrollmentProblems(e, d, channelCertificate, certificateRead).size() == 0 implies
    (e.manifestUrl.scheme == "https" and e.hosts.includes(e.manifestUrl.host) and isDigest(channelCertificate) and e.otaCertificate == channelCertificate and e.device == deviceName(d))
```

### An enrollment is written only on explicit execute, into a checkout whose updater sources and product makefile are what was reviewed, and never over an earlier one

The checkout must stage the reviewed updater with updates disabled, its
product makefile must already inherit that updater and match the digest
the operator gave, and no earlier enrollment or its receipt may exist;
otherwise, or when the enrollment itself is refused, the call is refused
with or without execute. Without execute the call only reports what it
would write. With it, the shell writes the overlay, the certificate and
`enrollment.mk` once, appends one inherit line to the product makefile
whose preimage digest the operator gave, and writes a new receipt.

```quint
type EnrollmentRun = PlanOnly | Execute
type EnrollmentCheckout = { updater: UpdaterSource, updaterInherited: bool, productMakefileMatches: bool, enrollmentExists: bool }
type EnrollmentOutcome = EnrollmentWritten | EnrollmentPlanned | EnrollmentRefused
pure def checkoutAdmitted(k: EnrollmentCheckout): bool =
  k.updater == ReviewedDisabledUpdater and k.updaterInherited and k.productMakefileMatches and not(k.enrollmentExists)
pure def enrollmentOutcome(execution: EnrollmentRun, e: Enrollment, d: ProductDescriptor, channelCertificate: Digest, certificateRead: Digest, k: EnrollmentCheckout): EnrollmentOutcome =
  if (enrollmentProblems(e, d, channelCertificate, certificateRead).size() > 0 or not(checkoutAdmitted(k))) EnrollmentRefused
  else if (execution == Execute) EnrollmentWritten else EnrollmentPlanned
pure val reviewedCheckout: EnrollmentCheckout = { updater: ReviewedDisabledUpdater, updaterInherited: true, productMakefileMatches: true, enrollmentExists: false }
pure val kValues = Set(reviewedCheckout, { ...reviewedCheckout, updater: ChangedUpdater }, { ...reviewedCheckout, updaterInherited: false },
  { ...reviewedCheckout, productMakefileMatches: false }, { ...reviewedCheckout, enrollmentExists: true })
pure def lawWrittenOnlyOnExecuteIntoTheReviewedCheckout(execution: EnrollmentRun, e: Enrollment, d: ProductDescriptor, channelCertificate: Digest, certificateRead: Digest, k: EnrollmentCheckout): bool =
  enrollmentOutcome(execution, e, d, channelCertificate, certificateRead, k) == EnrollmentWritten implies (execution == Execute and checkoutAdmitted(k))
```
