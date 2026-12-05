# Image provisioning

What an image sets up for the consumer's launcher before its first boot:
the default Home, assistant and Autofill offer, the launcher's notification,
Do Not Disturb and power-save access, the check that the launcher holds
everything it asks for, the component overrides that
keep the launcher eligible for the phone and messages roles, the image
features that image-only surfaces check, power-button voice on a listener
image, and the system apps that keep the lock screen, alarms and secure
capture. The writer is `src/image/provisioning.vibe` and the check
`src/image/holdings.vibe`, both exported from `@elizaos/os`; the sources are develop's `launcher-provisioning.mjs`,
`image-capability.mjs`, `aosp-clock-handlers.mjs` and `secure-camera.mjs`.

The shell reads the admitted APK's manifest ([APK admission](./apk.md)) with
`aapt dump xmltree` into `LauncherManifest`: one row per activity,
activity-alias, service, receiver or provider, its name qualified with the
package, with one `Handles` entry per intent filter (a filter it does not
recognise is `OtherIntent`) and the marks it read. Feature names are the
launcher package plus `.aosp_image` or `.feature.LISTENER`. Every file is
written once into the staged product and never overwritten. All of this is
staging output. Observations of the booted image's actual components, roles
and intent resolution establish whether Android applied it.

## Story: Make my launcher Home on first boot

> As a consumer, I want a fresh device to open my launcher as Home, and as the
> assistant when my product takes that role, so that the person starts in my
> product while the stock launcher stays as a way back.

### First-boot defaults name only components the APK declares once and exports, the assistant only when the product takes it, and only once the product's requirements hold

Home is a preferred-activity entry, the assistant `config_defaultAssistant`,
Autofill `config_defaultAutofillService`. Every Autofill service the APK
declares must be protected by `BIND_AUTOFILL_SERVICE`. Without the assistant role the APK may
declare only disabled assist activities. A product may require Autofill and
all-files access (`MANAGE_EXTERNAL_STORAGE`). Nothing removes the stock
launcher. Refusals come in the order of `ProvisioningProblem`.

```quint
import apk.* from "./apk"
type ComponentKind = ActivityKind | ServiceKind | ReceiverKind | ProviderKind
type Handles = HomeIntent | AssistIntent | AutofillIntent | InCallIntent | DialIntent | SmsDeliverIntent | WapPushMmsIntent | RespondViaSmstoIntent | SendToSmstoIntent | MmsAuthority | SecureCaptureIntent | OtherIntent
type ComponentMark = InCallUi | CarModeUi | GrantsUri | ShowWhenLocked | TurnScreenOn
type ManifestComponent = { name: str, kind: ComponentKind, exported: bool, enabledByDefault: bool, permission: str, handles: List[Handles], marks: List[ComponentMark] }
type LauncherManifest = { components: List[ManifestComponent], requestedPermissions: List[str], powerVoiceActivity: str }
type AssistantMode = NoAssistant | LauncherAssistant | ListenerAssistant({ power: bool })
type ProductRequires = { autofill: bool, allFilesAccess: bool }
type LockScreenPolicy = LauncherMayUseLockScreen | SystemOwnsLockScreen
type ProvisioningRequest = { assistant: AssistantMode, requires: ProductRequires, telephonyRoles: bool, lockScreen: LockScreenPolicy }
type DefaultComponent = DefaultOf({ name: str }) | NoDefault
type ProvisioningProblem = AutofillUnprotected | EnabledAssistWithoutRole | HomeNotExactlyOne | HomeNotExported | AssistNotExactlyOne | AssistNotExported
  | AutofillNotExactlyOne | AutofillNotExported | AutofillMissing | AllFilesAccessMissing | RoleHandlerUnfit({ handles: Handles }) | LockScreenSurfaceDeclared
type ProvisioningDefaults = ProvisioningAdmitted({ home: str, assistant: DefaultComponent, autofill: DefaultComponent, overrides: List[str] })
  | ProvisioningRefused({ problem: ProvisioningProblem })
pure val autofillPermission = "android.permission.BIND_AUTOFILL_SERVICE"
pure val allFilesAccessPermission = "android.permission.MANAGE_EXTERNAL_STORAGE"
pure val absentComponent: ManifestComponent = { name: "", kind: ProviderKind, exported: false, enabledByDefault: false, permission: "", handles: List(), marks: List() }
pure def takesAssistant(mode: AssistantMode): bool = mode != NoAssistant
pure def activitiesHandling(manifest: LauncherManifest, intent: Handles): List[ManifestComponent] = manifest.components.select(c => c.kind == ActivityKind and c.handles.includes(intent))
pure def autofillServices(manifest: LauncherManifest): List[ManifestComponent] = manifest.components.select(c => c.kind == ServiceKind and c.handles.includes(AutofillIntent))
pure def sole(components: List[ManifestComponent]): ManifestComponent = components.nthOr(0, absentComponent)
pure def defaultFor(components: List[ManifestComponent], wanted: bool): DefaultComponent = if (wanted and components.length() == 1) DefaultOf({ name: sole(components).name }) else NoDefault
pure def provisioningDefaults(manifest: LauncherManifest, request: ProvisioningRequest): ProvisioningDefaults = {
  val home = activitiesHandling(manifest, HomeIntent)
  val assist = activitiesHandling(manifest, AssistIntent)
  val autofill = autofillServices(manifest)
  val takes = takesAssistant(request.assistant)
  val unfit = if (request.telephonyRoles) telephonyHandlers.select(h => not(handlerFits(manifest, h))) else List()
  if (autofill.some(c => c.permission != autofillPermission)) ProvisioningRefused({ problem: AutofillUnprotected })
  else if (not(takes) and assist.some(c => c.enabledByDefault)) ProvisioningRefused({ problem: EnabledAssistWithoutRole })
  else if (home.length() != 1) ProvisioningRefused({ problem: HomeNotExactlyOne })
  else if (not(sole(home).exported)) ProvisioningRefused({ problem: HomeNotExported })
  else if (takes and assist.length() != 1) ProvisioningRefused({ problem: AssistNotExactlyOne })
  else if (takes and not(sole(assist).exported)) ProvisioningRefused({ problem: AssistNotExported })
  else if (autofill.length() > 1) ProvisioningRefused({ problem: AutofillNotExactlyOne })
  else if (autofill.length() == 1 and not(sole(autofill).exported)) ProvisioningRefused({ problem: AutofillNotExported })
  else if (request.requires.autofill and autofill.length() == 0) ProvisioningRefused({ problem: AutofillMissing })
  else if (request.requires.allFilesAccess and not(manifest.requestedPermissions.includes(allFilesAccessPermission))) ProvisioningRefused({ problem: AllFilesAccessMissing })
  else if (unfit.length() > 0) ProvisioningRefused({ problem: RoleHandlerUnfit({ handles: unfit.nthOr(0, noHandler).handles }) })
  else if (request.lockScreen == SystemOwnsLockScreen and lockScreenSurfaces(manifest).length() > 0) ProvisioningRefused({ problem: LockScreenSurfaceDeclared })
  else ProvisioningAdmitted({ home: sole(home).name, assistant: defaultFor(assist, takes), autofill: defaultFor(autofill, true),
    overrides: if (request.telephonyRoles) telephonyHandlers.listMap(h => sole(handlerMatches(manifest, h)).name) else List() })
}
pure def provisioningAdmitted(defaults: ProvisioningDefaults): bool = match defaults { | ProvisioningAdmitted(d) => true | _ => false }
pure val requestValues = {
  val base = { assistant: NoAssistant, requires: { autofill: false, allFilesAccess: false }, telephonyRoles: false, lockScreen: LauncherMayUseLockScreen }
  Set(base, { ...base, assistant: LauncherAssistant }, { ...base, assistant: ListenerAssistant({ power: false }) }, { ...base, assistant: ListenerAssistant({ power: true }) },
    { ...base, telephonyRoles: true }, { ...base, lockScreen: SystemOwnsLockScreen },
    { assistant: LauncherAssistant, requires: { autofill: true, allFilesAccess: true }, telephonyRoles: true, lockScreen: SystemOwnsLockScreen })
}
pure def lawDefaultsAreDeclaredExportedComponents(manifest: LauncherManifest, request: ProvisioningRequest): bool = {
  val defaults = provisioningDefaults(manifest, request)
  match defaults {
    | ProvisioningAdmitted(d) => activitiesHandling(manifest, HomeIntent).length() == 1 and activitiesHandling(manifest, HomeIntent).every(c => c.name == d.home and c.exported)
      and autofillServices(manifest).every(c => c.exported and c.permission == autofillPermission) and (d.assistant == NoDefault iff not(takesAssistant(request.assistant)))
      and (takesAssistant(request.assistant) implies activitiesHandling(manifest, AssistIntent).every(c => c.exported and d.assistant == DefaultOf({ name: c.name })))
      and (request.requires.autofill implies d.autofill != NoDefault) and (request.requires.allFilesAccess implies manifest.requestedPermissions.includes(allFilesAccessPermission))
    | _ => true
  }
}
pure def lawWithoutTheRoleAnEnabledAssistIsRefused(manifest: LauncherManifest, request: ProvisioningRequest): bool =
  (request.assistant == NoAssistant and activitiesHandling(manifest, AssistIntent).some(c => c.enabledByDefault)) implies not(provisioningAdmitted(provisioningDefaults(manifest, request)))
```

## Story: Keep my launcher eligible for the phone and messages roles without assigning them

> As a consumer, I want my image to keep my launcher's phone and messages
> handlers available, so that the person can pick my launcher for calls and
> texts while sysconfig overrides alone never assign a role (first-run
> provisioning in [firstRun](./firstRun.md) owns default-role assignment on
> eligible devices).

### Role overrides enable each required handler, found once and disabled in the APK with its exact protection, and assign no role

The override is a sysconfig `<component-override>` that Android applies at
package scan, so it survives APK updates. It only enables components; the
output has no way to name a role holder. The consumer's first-run interface
requests roles through the [system role bridge](../android/system.md);
sysconfig alone assigns none. The in-call service must declare the
in-call UI and no car-mode UI; the MMS provider is private, for the
authority `<package>.mms`, and grants URI permissions. The dial activity
handles `DIAL` with and without `tel`.

```quint
type DefaultRole = HomeRole | AssistantRole | DialerRole | SmsRole
type RoleHandler = { kind: ComponentKind, handles: Handles, exported: bool, permission: str, marks: List[ComponentMark] }
pure val telephonyHandlers: List[RoleHandler] = List(
  { kind: ServiceKind, handles: InCallIntent, exported: true, permission: "android.permission.BIND_INCALL_SERVICE", marks: List(InCallUi) },
  { kind: ActivityKind, handles: DialIntent, exported: true, permission: "", marks: List() },
  { kind: ReceiverKind, handles: SmsDeliverIntent, exported: true, permission: "android.permission.BROADCAST_SMS", marks: List() },
  { kind: ReceiverKind, handles: WapPushMmsIntent, exported: true, permission: "android.permission.BROADCAST_WAP_PUSH", marks: List() },
  { kind: ServiceKind, handles: RespondViaSmstoIntent, exported: true, permission: "android.permission.SEND_RESPOND_VIA_MESSAGE", marks: List() },
  { kind: ActivityKind, handles: SendToSmstoIntent, exported: true, permission: "", marks: List() },
  { kind: ProviderKind, handles: MmsAuthority, exported: false, permission: "", marks: List(GrantsUri) })
pure val noHandler: RoleHandler = { kind: ServiceKind, handles: OtherIntent, exported: false, permission: "", marks: List() }
pure def handlerMatches(manifest: LauncherManifest, handler: RoleHandler): List[ManifestComponent] = manifest.components.select(c => c.handles.includes(handler.handles))
pure def handlerFits(manifest: LauncherManifest, handler: RoleHandler): bool = {
  val matches = handlerMatches(manifest, handler)
  val c = sole(matches)
  matches.length() == 1 and c.kind == handler.kind and not(c.enabledByDefault) and c.exported == handler.exported and c.permission == handler.permission
    and handler.marks.every(m => c.marks.includes(m)) and not(c.marks.includes(CarModeUi))
}
pure val manifestValues = {
  val home = { name: "p.Home", kind: ActivityKind, exported: true, enabledByDefault: true, permission: "", handles: List(HomeIntent), marks: List() }
  val assist = { ...home, name: "p.Assist", enabledByDefault: false, handles: List(AssistIntent) }
  val power = { ...home, name: "p.Power", enabledByDefault: false, permission: "android.permission.STATUS_BAR_SERVICE", handles: List() }
  val autofill = { ...home, name: "p.Fill", kind: ServiceKind, permission: autofillPermission, handles: List(AutofillIntent) }
  val roles = telephonyHandlers.listMap(h => { name: "p.Role", kind: h.kind, exported: h.exported, enabledByDefault: false, permission: h.permission, handles: List(h.handles), marks: h.marks })
  val launcher = List(home, assist, power, autofill)
  val listen = { ...home, name: "p.Listen", kind: ServiceKind, permission: notificationListenerPermission, handles: List() }
  val full = { components: launcher.concat(roles).append(listen), requestedPermissions: List(allFilesAccessPermission, dndAccessPermission), powerVoiceActivity: "p.Power" }
  Set(full, { ...full, components: launcher }, { ...full, components: List(home, { ...assist, enabledByDefault: true }, power, autofill) },
    { ...full, components: List(home, home, assist) }, { ...full, components: List({ ...home, exported: false }, assist) },
    { ...full, components: List(home, assist, { ...autofill, permission: "" }) }, { ...full, components: List(home, assist), requestedPermissions: List() },
    { ...full, components: List({ ...home, marks: List(ShowWhenLocked) }, { ...assist, handles: List(AssistIntent, OtherIntent) }, power) },
    { ...full, components: launcher.concat(roles).concat(List({ ...power, name: "p.Capture", handles: List(SecureCaptureIntent) })) }, { ...full, powerVoiceActivity: "" },
    { ...full, components: launcher.concat(roles.listMap(c => { ...c, enabledByDefault: true })) }, { ...full, components: launcher.concat(roles.listMap(c => { ...c, marks: List(CarModeUi) })) })
}
pure def lawOverridesEnableOnlyDisabledHandlers(manifest: LauncherManifest, request: ProvisioningRequest): bool = {
  val defaults = provisioningDefaults(manifest, request)
  match defaults { | ProvisioningAdmitted(d) => d.overrides.length() == (if (request.telephonyRoles) telephonyHandlers.length() else 0)
    and d.overrides.every(n => manifest.components.some(c => c.name == n and not(c.enabledByDefault))) | _ => true }
}
pure def lawEnabledHandlerIsRefused(manifest: LauncherManifest, request: ProvisioningRequest): bool =
  (request.telephonyRoles and telephonyHandlers.some(h => handlerMatches(manifest, h).some(c => c.enabledByDefault))) implies not(provisioningAdmitted(provisioningDefaults(manifest, request)))
```

### An image declares Home, the assistant when the product takes it, and the dialer and SMS app when it declares telephony roles, each backed by an admitted component

The consumer's first-run interface requests exactly these roles, the dialer
and SMS app only on a device that also has telephony. This requested set
does not establish that Android assigned a role.

```quint
pure def imageRoles(request: ProvisioningRequest): Set[DefaultRole] =
  Set(HomeRole).union(if (takesAssistant(request.assistant)) Set(AssistantRole) else Set()).union(if (request.telephonyRoles) Set(DialerRole, SmsRole) else Set())
pure def lawDeclaredRolesHaveAdmittedHandlers(manifest: LauncherManifest, request: ProvisioningRequest): bool = {
  val defaults = provisioningDefaults(manifest, request)
  match defaults { | ProvisioningAdmitted(d) => (imageRoles(request).contains(AssistantRole) implies d.assistant != NoDefault)
    and (imageRoles(request).contains(DialerRole) implies d.overrides.length() > 0) | _ => true }
}
```

## Story: Give my launcher notification, Do Not Disturb and power-save access on first boot

> As a consumer whose launcher is the person's assistant, I want the image to
> give it notification access, Do Not Disturb access and the battery
> optimisation exemption before first boot, so that the person is never asked
> for what my image already decided.

### Launcher access names only a notification listener the APK declares once, exported and protected for the system, and Do Not Disturb access only for a launcher that requests it

The listener's package is `config_defaultListenerAccessPackages`, Do Not
Disturb access `config_defaultDndAccessPackages` beside AOSP's own Camera2,
and the power-save exemption a product sysconfig `allow-in-power-save` entry,
which also exempts the launcher's exact alarms. Android applies these
defaults at first boot. The person can turn notification and Do Not Disturb
access off in Settings. The power-save exemption is permanent: it puts the
launcher on Android's system allow-list, which Settings shows as not
changeable and only another image removes, so a consumer that wants the
person to decide leaves it out and asks for the exemption from the
launcher instead. An empty listener asks for no notification access. This is
written apart from Home, so an image gives it whether or not it provisions
Home.

```quint
type LauncherAccess = { listener: str, dndAccess: bool, powerSaveExempt: bool }
type AccessProblem = ListenerNotDeclared | ListenerUnprotected | DndAccessUnrequested
type LauncherAccessResult = LauncherAccessAdmitted | LauncherAccessRefused({ problem: AccessProblem })
pure val notificationListenerPermission = "android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"
pure val dndAccessPermission = "android.permission.ACCESS_NOTIFICATION_POLICY"
pure def listenersNamed(manifest: LauncherManifest, name: str): List[ManifestComponent] = manifest.components.select(c => c.kind == ServiceKind and c.name == name)
pure def launcherAccess(manifest: LauncherManifest, access: LauncherAccess): LauncherAccessResult = {
  val named = listenersNamed(manifest, access.listener)
  if (access.listener != "" and named.length() != 1) LauncherAccessRefused({ problem: ListenerNotDeclared })
  else if (access.listener != "" and not(sole(named).exported and sole(named).permission == notificationListenerPermission)) LauncherAccessRefused({ problem: ListenerUnprotected })
  else if (access.dndAccess and not(manifest.requestedPermissions.includes(dndAccessPermission))) LauncherAccessRefused({ problem: DndAccessUnrequested })
  else LauncherAccessAdmitted
}
pure val accessValues = Set({ listener: "p.Listen", dndAccess: true, powerSaveExempt: true }, { listener: "", dndAccess: false, powerSaveExempt: true },
  { listener: "p.Home", dndAccess: false, powerSaveExempt: false }, { listener: "p.Gone", dndAccess: true, powerSaveExempt: true })
pure def lawAccessNamesOnlyAProtectedDeclaredListener(manifest: LauncherManifest, access: LauncherAccess): bool =
  launcherAccess(manifest, access) == LauncherAccessAdmitted implies
    ((access.listener != "" implies listenersNamed(manifest, access.listener).length() == 1
      and listenersNamed(manifest, access.listener).every(c => c.exported and c.permission == notificationListenerPermission))
      and (access.dndAccess implies manifest.requestedPermissions.includes(dndAccessPermission)))
```

## Story: Check that my launcher holds everything it asks for

> As a consumer, I want a check that the launcher I staged, and the product
> built from it, hold every permission, role and access the launcher asks for,
> so that nothing my image could give is left for the person to allow.

### A staged launcher is a privileged product app holding each permission it asks for in a way Android allows

Each permission the launcher's APK asks for on the image's SDK is classed by
the protection the frameworks manifest of the image's source,
`frameworks/base/core/res/AndroidManifest.xml`, gives it; one it does not
declare is the launcher's own or another app's and needs nothing. Android
grants a normal permission at install, a privileged one only when the
launcher's allow-list names it, and a dangerous one only as a first-boot
grant. One gated behind an app-op needs a way the image has: the
preinstalled grant for all-files access, the assistant role for drawing
over other apps, Android's own default for full-screen intents and special
foreground services, or the consumer naming it the person's own choice.
When the framework declares a protection this check cannot verify, such as
signature-only, the check reports that permission as unverified.
Android applies a first-boot grant only to a dangerous permission the
launcher asks for, so each grant must be one. The launcher is a privileged
module of the product partition, and every access the consumer requires is
staged: Home, the assistant, dialer and SMS defaults, Autofill, notification
and Do Not Disturb access, the power-save exemption and the image feature.
The check reads what the stagers wrote, and a refusal names every problem.

```quint
type Protection = NormalPermission | DangerousPermission | PrivilegedPermission | AppOpPermission | UnverifiedFrameworkPermission | OtherPermission
type Requested = { name: str, protection: Protection }
type LauncherHeld = HomeHeld | AssistantHeld | DialerHeld | SmsHeld | AutofillHeld | ListenerAccessHeld | DndAccessHeld | PowerSaveHeld | ImageFeatureHeld
type HoldingWay = InstallTime | PrivappAllowList | FirstBootGrant | ByPreinstall | ByAssistantRole | ByDefault | OwnersChoice | NotAndroids | NoWay
type Holdings = { productPrivApp: bool, allowList: List[str], grants: List[str], access: List[LauncherHeld], requested: List[Requested] }
type HoldingPolicy = { ownersChoices: List[str], required: List[LauncherHeld] }
type HoldingProblem = NotAProductPrivApp | PrivilegeUnlisted | DangerousNotGranted | GrantNotRequested | AppOpWithoutAWay | FrameworkPermissionUnverified | AccessMissing
pure val drawOverAppsPermission = "android.permission.SYSTEM_ALERT_WINDOW"
pure val appOpsAllowedByDefault = List("android.permission.USE_FULL_SCREEN_INTENT", "android.permission.FOREGROUND_SERVICE_SPECIAL_USE")
pure def appOpWay(permission: str, holdings: Holdings, consumer: HoldingPolicy): HoldingWay =
  if (permission == allFilesAccessPermission) ByPreinstall
  else if (permission == drawOverAppsPermission and holdings.access.includes(AssistantHeld)) ByAssistantRole
  else if (appOpsAllowedByDefault.includes(permission)) ByDefault
  else if (consumer.ownersChoices.includes(permission)) OwnersChoice
  else NoWay
pure def wayOf(r: Requested, holdings: Holdings, consumer: HoldingPolicy): HoldingWay = {
  val protection = r.protection
  match protection {
    | NormalPermission => InstallTime
    | PrivilegedPermission => if (holdings.allowList.includes(r.name)) PrivappAllowList else NoWay
    | DangerousPermission => if (holdings.grants.includes(r.name)) FirstBootGrant else NoWay
    | AppOpPermission => appOpWay(r.name, holdings, consumer)
    | UnverifiedFrameworkPermission => NoWay
    | OtherPermission => NotAndroids
  }
}
pure def unheld(holdings: Holdings, consumer: HoldingPolicy, protection: Protection): bool =
  holdings.requested.some(r => r.protection == protection and wayOf(r, holdings, consumer) == NoWay)
pure def holdingProblemIf(found: bool, problem: HoldingProblem): List[HoldingProblem] = if (found) List(problem) else List()
pure def holdingProblems(holdings: Holdings, consumer: HoldingPolicy): List[HoldingProblem] =
  holdingProblemIf(not(holdings.productPrivApp), NotAProductPrivApp)
    .concat(holdingProblemIf(unheld(holdings, consumer, PrivilegedPermission), PrivilegeUnlisted))
    .concat(holdingProblemIf(unheld(holdings, consumer, DangerousPermission), DangerousNotGranted))
    .concat(holdingProblemIf(holdings.grants.some(g => not(holdings.requested.some(r => r.name == g and r.protection == DangerousPermission))), GrantNotRequested))
    .concat(holdingProblemIf(unheld(holdings, consumer, AppOpPermission), AppOpWithoutAWay))
    .concat(holdingProblemIf(unheld(holdings, consumer, UnverifiedFrameworkPermission), FrameworkPermissionUnverified))
    .concat(holdingProblemIf(consumer.required.some(a => not(holdings.access.includes(a))), AccessMissing))
pure val heldLauncher: Holdings = { productPrivApp: true, allowList: List("p.PRIVILEGED"), grants: List("p.DANGEROUS"), access: List(HomeHeld, AssistantHeld),
  requested: List({ name: "p.PRIVILEGED", protection: PrivilegedPermission }, { name: "p.DANGEROUS", protection: DangerousPermission }, { name: "p.NORMAL", protection: NormalPermission },
    { name: allFilesAccessPermission, protection: AppOpPermission }, { name: drawOverAppsPermission, protection: AppOpPermission }, { name: "p.OWN", protection: OtherPermission }) }
pure val holdingsValues = Set(heldLauncher, { ...heldLauncher, productPrivApp: false }, { ...heldLauncher, allowList: List() }, { ...heldLauncher, grants: List() },
  { ...heldLauncher, grants: List("p.DANGEROUS", "p.UNASKED") }, { ...heldLauncher, access: List(HomeHeld) },
  { ...heldLauncher, requested: heldLauncher.requested.append({ name: "p.INSTALLS", protection: AppOpPermission }) })
pure val consumerValues = Set({ ownersChoices: List(), required: List(HomeHeld) }, { ownersChoices: List("p.INSTALLS"), required: List(HomeHeld, AssistantHeld) },
  { ownersChoices: List(), required: List(PowerSaveHeld) })
pure def lawAHeldLauncherHasAWayForEverythingItAsksFor(holdings: Holdings, consumer: HoldingPolicy): bool =
  holdingProblems(holdings, consumer).length() == 0 implies (holdings.productPrivApp and holdings.requested.every(r => wayOf(r, holdings, consumer) != NoWay)
    and consumer.required.every(a => holdings.access.includes(a)))
```

### A built product holds the staged launcher in its product priv-app directory and keeps each default the launcher needs after every overlay Android applies

A phone takes a framework default from `framework-res.apk` and then from
each static overlay that targets `android`, partition by partition in
Android's order (system, vendor, odm, oem, product, system_ext) and within a
partition by priority and then path; the last one that sets it wins. A
product that enforces runtime resource overlays builds its
`PRODUCT_PACKAGE_OVERLAYS` into such overlays rather than into
`framework-res.apk`, and a device's own overlays can set the same default,
so the check reads them all. The defaults are `config_defaultAssistant`,
`config_defaultDialer`, `config_defaultSms`,
`config_defaultAutofillService`, `config_defaultListenerAccessPackages` and
`config_defaultDndAccessPackages`, each for an access the consumer
requires. Assistant, dialer and SMS defaults name a package, Autofill
names a component of that package, and notification and Do Not Disturb
defaults may name it in a colon-separated list. Overlays ordered by a partition's configuration file, or
partitions reordered by the product, are not read, so such a product is
refused rather than passed on an order the check did not see. A settings
default is read the same way, from `SettingsProvider.apk` and the overlays
that target it.

```quint
type BuiltDefault = { held: LauncherHeld, applied: List[bool] }
type BuiltLauncher = { installed: bool, orderUnread: bool, defaults: List[BuiltDefault] }
type BuiltProblem = LauncherNotInstalled | OverlayOrderUnread | DefaultLost({ held: LauncherHeld })
pure def keepsTheLauncher(d: BuiltDefault): bool = d.applied.length() > 0 and d.applied.nthOr(d.applied.length() - 1, false)
pure def builtProblems(built: BuiltLauncher): List[BuiltProblem] =
  (if (built.installed) List() else List(LauncherNotInstalled))
    .concat(if (built.orderUnread) List(OverlayOrderUnread) else List())
    .concat(built.defaults.select(d => not(keepsTheLauncher(d))).listMap(d => DefaultLost({ held: d.held })))
```

## Story: Keep image-only features honest

> As a consumer, I want a surface that only my image can back to answer only on
> my image, so that a sideloaded copy of my app never claims phone, contacts or
> SMS access it cannot have.

### An image-only surface answers only from a system install that sees the image feature at or above the current version

Only an image puts `<package>.aosp_image` (version 1) in the product partition;
a sideloaded install refuses even if such a feature were present.

```quint
type HostInstall = SystemInstall | UserInstall
type FeatureReading = FeatureMissing | FeatureAt({ version: int })
pure val imageFeatureVersion = 1
pure def imageSurfaceAvailable(install: HostInstall, feature: FeatureReading): bool =
  install == SystemInstall and match feature { | FeatureAt(f) => f.version >= imageFeatureVersion | _ => false }
pure val featureValues = Set(FeatureMissing, FeatureAt({ version: 0 }), FeatureAt({ version: 1 }), FeatureAt({ version: 2 }))
pure def lawSideloadedOrStaleHostHasNoImageSurface(install: HostInstall, feature: FeatureReading): bool =
  not(imageSurfaceAvailable(UserInstall, feature)) and not(imageSurfaceAvailable(install, FeatureAt({ version: imageFeatureVersion - 1 })))
```

### The capability overlay for a presigned host is written only in production, for a resource that defaults false and only system or product may overlay

A presigned host cannot be rebuilt, so the image sets its boolean with a static
product-partition resource overlay; the host still needs a system install.

```quint
type OverlayPolicy = SystemOrProductPolicy | OtherPolicy
type HostResource = { defaultsFalse: bool, policies: List[OverlayPolicy] }
type OverlayProblem = OverlayInDevelopment | OwnerApkNotAdmitted | ResourceDefaultsTrue | ResourceNotOverlayable | ResourceOverlayableByOthers
type CapabilityOverlay = CapabilityOverlayWritten | CapabilityOverlayRefused({ problem: OverlayProblem })
pure def ruleForOverlayResource(resource: HostResource): CapabilityOverlay =
  if (not(resource.defaultsFalse)) CapabilityOverlayRefused({ problem: ResourceDefaultsTrue })
  else if (resource.policies.length() == 0) CapabilityOverlayRefused({ problem: ResourceNotOverlayable })
  else if (resource.policies.some(p => p != SystemOrProductPolicy)) CapabilityOverlayRefused({ problem: ResourceOverlayableByOthers })
  else CapabilityOverlayWritten
pure def capabilityOverlay(mode: StagingMode, resource: HostResource): CapabilityOverlay =
  if (mode != StageProduction) CapabilityOverlayRefused({ problem: OverlayInDevelopment }) else ruleForOverlayResource(resource)
pure val resourceValues = Set({ defaultsFalse: true, policies: List(SystemOrProductPolicy) }, { defaultsFalse: false, policies: List(SystemOrProductPolicy) },
  { defaultsFalse: true, policies: List() }, { defaultsFalse: true, policies: List(SystemOrProductPolicy, OtherPolicy) })
pure def lawOverlayOnlyForAProtectedFalseDefault(mode: StagingMode, resource: HostResource): bool = capabilityOverlay(mode, resource) == CapabilityOverlayWritten implies
  (mode == StageProduction and resource.defaultsFalse and resource.policies.length() > 0 and resource.policies.every(p => p == SystemOrProductPolicy))
```

### Owner development stages the capability overlay only from the admitted release APK with packaged mocks off

An explicit owner-development staging request reads the release manifest,
signer, packaged build flags and compiled resource table from the same private
APK copy. The resource must have a false default and only system or product
may overlay it. The overlay and system feature declaration are written with
the launcher. Composition checks the published stage against that recipe.
The workflow preserves the owner's Home, assistant and Autofill defaults.
Android still has to grant the image feature and apply the overlay.
When owner telephony is requested, the same stage checks every disabled
telephony handler and writes the approved component overrides. It identifies
the launcher only as the default Dialer and SMS candidate for a fresh image.

```quint
type OwnerOverlayApk = { buildType: ApkBuildType, bundle: BundleFlags, signer: SignerObservation, reviewedSigner: Digest }
pure def ownerTelephonyRequest(requires: ProductRequires): ProvisioningRequest = {
  assistant: NoAssistant, requires: requires, telephonyRoles: true, lockScreen: SystemOwnsLockScreen
}
pure val ownerApkValues = {
  val certificate = Sha256({ hex: "a1" })
  val approved = { buildType: ReleaseBuild, bundle: MocksOff, signer: OneSigner({ certificate: certificate }), reviewedSigner: certificate }
  Set(approved, { ...approved, buildType: DebuggableBuild }, { ...approved, bundle: MocksOn }, { ...approved, bundle: FlagsMissing },
    { ...approved, signer: NoSigner }, { ...approved, reviewedSigner: Sha256({ hex: "c1" }) })
}
pure def ownerOverlayApkAdmitted(ownerApk: OwnerOverlayApk): bool =
  ownerApk.buildType == ReleaseBuild and ownerApk.bundle == MocksOff and signedBy(ownerApk.signer, ownerApk.reviewedSigner)
pure def ownerCapabilityOverlay(ownerApk: OwnerOverlayApk, resource: HostResource): CapabilityOverlay =
  if (ownerOverlayApkAdmitted(ownerApk)) ruleForOverlayResource(resource)
  else CapabilityOverlayRefused({ problem: OwnerApkNotAdmitted })
pure def lawOwnerOverlayNeedsTheReviewedRelease(ownerApk: OwnerOverlayApk, resource: HostResource): bool =
  ownerCapabilityOverlay(ownerApk, resource) == CapabilityOverlayWritten implies
  (ownerApk.buildType == ReleaseBuild and ownerApk.bundle == MocksOff and signedBy(ownerApk.signer, ownerApk.reviewedSigner)
    and resource.defaultsFalse and resource.policies.length() > 0 and resource.policies.every(p => p == SystemOrProductPolicy))
```

## Story: Start voice from the power button only on a listener image

> As a consumer with a wake listener, I want the power button to start voice
> only on an image staged for it, so that no other app or image can trigger my
> assistant's protected voice entry.

### Listener activation enables exactly the launcher's disabled plain assist activity and, for power voice, its protected power child, given the power bundle without the assist bundle and the long-press overlay

The image writes `<package>.feature.LISTENER` (version 1) and one component
override. The assist activity is exported, with only the plain assist filter and
no permission. The power child is the activity named by the meta-data
`ai.eliza.os.POWER_VOICE_ACTIVITY`: exported, disabled, protected by
`STATUS_BAR_SERVICE`, with no intent filter. `power` and `assist` change the
same SystemUI source, so naming both is refused; the overlay is the listener's
`config_longPressOnPowerBehavior`.

```quint
type SystemuiPatch = ChipPatch | OpsPatch | AssistPatch | PowerPatch
type ListenerStaging = { patches: Set[SystemuiPatch], longPressAssistant: bool }
type ActivationProblem = NotAListenerImage | AssistAndPowerPatches | AssistNotDisabledPlain | PowerChildNotProtected | PowerPatchMissing | LongPressOverlayMissing
type ListenerActivation = ActivationWritten({ assistant: str, power: DefaultComponent }) | ActivationRefused({ problem: ActivationProblem })
type FeatureKind = AospImageFeature | ListenerFeature
pure val powerPermission = "android.permission.STATUS_BAR_SERVICE"
pure def disabledExported(c: ManifestComponent): bool = c.kind == ActivityKind and c.exported and not(c.enabledByDefault)
pure def powerChildAdmitted(manifest: LauncherManifest): bool = {
  val named = manifest.components.select(c => c.name == manifest.powerVoiceActivity)
  manifest.powerVoiceActivity != "" and named.length() == 1 and disabledExported(sole(named)) and sole(named).permission == powerPermission and sole(named).handles.length() == 0
}
pure def listenerPower(mode: AssistantMode): bool = match mode { | ListenerAssistant(l) => l.power | _ => false }
pure def listenerImage(mode: AssistantMode): bool = match mode { | ListenerAssistant(l) => true | _ => false }
pure def listenerActivation(manifest: LauncherManifest, request: ProvisioningRequest, staging: ListenerStaging): ListenerActivation = {
  val assist = activitiesHandling(manifest, AssistIntent)
  val power = listenerPower(request.assistant)
  if (not(listenerImage(request.assistant))) ActivationRefused({ problem: NotAListenerImage })
  else if (staging.patches.contains(AssistPatch) and staging.patches.contains(PowerPatch)) ActivationRefused({ problem: AssistAndPowerPatches })
  else if (not(assist.length() == 1 and disabledExported(sole(assist)) and sole(assist).permission == "" and sole(assist).handles == List(AssistIntent)))
    ActivationRefused({ problem: AssistNotDisabledPlain })
  else if (power and not(powerChildAdmitted(manifest))) ActivationRefused({ problem: PowerChildNotProtected })
  else if (power and not(staging.patches.contains(PowerPatch))) ActivationRefused({ problem: PowerPatchMissing })
  else if (power and not(staging.longPressAssistant)) ActivationRefused({ problem: LongPressOverlayMissing })
  else ActivationWritten({ assistant: sole(assist).name, power: if (power) DefaultOf({ name: manifest.powerVoiceActivity }) else NoDefault })
}
pure def imageFeatures(activation: ListenerActivation): Set[FeatureKind] =
  match activation { | ActivationWritten(a) => Set(AospImageFeature, ListenerFeature) | _ => Set(AospImageFeature) }
pure val stagingValues = Set({ patches: Set(ChipPatch, OpsPatch, PowerPatch), longPressAssistant: true }, { patches: Set(ChipPatch, OpsPatch), longPressAssistant: true },
  { patches: Set(ChipPatch, OpsPatch, PowerPatch, AssistPatch), longPressAssistant: true }, { patches: Set(ChipPatch, OpsPatch, PowerPatch), longPressAssistant: false })
pure def lawActivationEnablesOnlyDisabledExportedActivities(manifest: LauncherManifest, request: ProvisioningRequest, staging: ListenerStaging): bool = {
  val activation = listenerActivation(manifest, request, staging)
  match activation { | ActivationWritten(a) => listenerImage(request.assistant) and imageFeatures(activation).contains(ListenerFeature)
    and manifest.components.some(c => c.name == a.assistant and disabledExported(c) and c.handles == List(AssistIntent))
    and (a.power != NoDefault implies (a.power == DefaultOf({ name: manifest.powerVoiceActivity }) and powerChildAdmitted(manifest)))
    and not(staging.patches.contains(AssistPatch) and staging.patches.contains(PowerPatch)) and (a.power != NoDefault iff listenerPower(request.assistant))
    and (a.power != NoDefault implies (staging.patches.contains(PowerPatch) and staging.longPressAssistant))
    | _ => not(imageFeatures(activation).contains(ListenerFeature)) }
}
```

## Story: Leave the lock screen, alarms and secure capture to the system

> As a consumer, I want every image to keep the system Clock and secure camera,
> so that alarms ring and capture over the lock screen stays the system's, never
> my launcher's.

### Where the system owns the lock screen, an admitted launcher declares no activity shown when locked, turning the screen on, or handling secure capture

```quint
pure def lockScreenSurfaces(manifest: LauncherManifest): List[ManifestComponent] = manifest.components.select(c => c.kind == ActivityKind
  and (c.marks.includes(ShowWhenLocked) or c.marks.includes(TurnScreenOn) or c.handles.includes(SecureCaptureIntent)))
pure def lawSystemLockScreenAdmitsNoLauncherSurface(manifest: LauncherManifest, request: ProvisioningRequest): bool =
  (request.lockScreen == SystemOwnsLockScreen and provisioningAdmitted(provisioningDefaults(manifest, request))) implies lockScreenSurfaces(manifest).length() == 0
```

### The product requires DeskClock exactly once

Adding the requirement to a makefile that has it leaves it unchanged; a
makefile that names it twice is refused. The booted image must resolve all
`clockAlarmActions` to DeskClock. Staging alone establishes no such
resolution; observed resolution does not prove an alarm rings.

```quint
type ClockRequirement = ClockAdded | ClockKept | ClockNamedTwice
pure val clockPackage = "com.android.deskclock"
pure def clockRequirement(clockLines: int): ClockRequirement = if (clockLines <= 0) ClockAdded else if (clockLines == 1) ClockKept else ClockNamedTwice
pure def clockLinesAfter(clockLines: int): int = if (clockLines <= 0) 1 else clockLines
pure val clockLinesValues = Set(0, 1, 2)
pure def lawAdmittedClockIsRequiredOnce(clockLines: int): bool =
  clockRequirement(clockLines) != ClockNamedTwice implies (clockLinesAfter(clockLines) == 1 and clockRequirement(clockLinesAfter(clockLines)) == ClockKept)
```

### The secure camera overlay is staged only from verified Camera2 source and points the power gesture at Camera2

The overlay adds `Camera2` and enables the double-press power gesture for it.
The shell verifies the Camera2 modules at their reviewed commits and bytes and
passes the contract digest; staging is not device evidence.

```quint
type CameraSource = CameraSourceVerified({ contract: Digest }) | CameraSourceUnverified
type CameraStaging = CameraStaged({ gesturePackage: str, contract: Digest }) | CameraRefused
pure val secureCameraPackage = "com.android.camera2"
pure def secureCameraStaging(source: CameraSource): CameraStaging = match source {
  | CameraSourceVerified(v) => if (isDigest(v.contract)) CameraStaged({ gesturePackage: secureCameraPackage, contract: v.contract }) else CameraRefused
  | _ => CameraRefused
}
pure val sourceValues = Set(CameraSourceVerified({ contract: Sha256({ hex: "a1" }) }), CameraSourceVerified({ contract: NotADigest }), CameraSourceUnverified)
pure def lawCameraStagedOnlyFromAReviewedContract(source: CameraSource): bool = {
  val staged = secureCameraStaging(source)
  match staged { | CameraStaged(s) => isDigest(s.contract) and s.gesturePackage == secureCameraPackage and source == CameraSourceVerified({ contract: s.contract }) | _ => true }
}
```
