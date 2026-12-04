# Runtime settings

The sources are `runtime.ts` (`getSetting`, `setSetting`) and
`settings.ts`. Each `SettingLayers` represents
one key of one runtime. The registry composes every runtime and key with
shared-container identity retained across key creation.
Secret encryption and envelope authentication are specified in
[key management](./settingsKeys.md).

## Story: Resolve the same setting in every host

> As a host author, I want each agent configured independently with the
> existing precedence of character secrets, direct settings, extra
> settings, nested secrets, character environment and constructor
> settings, so that every host resolves the same value.

### Resolution preserves precedence and valid false zero and empty values

Only absence advances to the next layer. Character environment direct
values precede `env.vars`. Ordinary `getSetting` has no process-environment
fallback. The source's explicitly named host policy settings retain their
separate environment resolution contracts.

```quint
type Value = Missing | Text({ text: str }) | BooleanValue({ enabled: bool }) | NumericValue({ number: int })
type SettingLayers = { secret: Value, direct: Value, extra: Value, nested: Value, nestedAliasesSecret: bool, environment: Value, variables: Value, constructorValue: Value }
pure val emptyLayers: SettingLayers = { secret: Missing, direct: Missing, extra: Missing, nested: Missing, nestedAliasesSecret: false, environment: Missing, variables: Missing, constructorValue: Missing }
pure val valueValues = Set(Missing, Text({ text: "" }), Text({ text: "true" }), Text({ text: "credential" }), BooleanValue({ enabled: false }), NumericValue({ number: 0 }))
pure val fallbackValues = valueValues
pure val layersValues = Set(emptyLayers, { ...emptyLayers, secret: Text({ text: "credential" }), direct: BooleanValue({ enabled: false }) }, { ...emptyLayers, direct: NumericValue({ number: 0 }), constructorValue: Text({ text: "fallback" }) })
pure def isMissing(value: Value): bool = match value { | Missing => true | _ => false }
pure def firstValue(preferred: Value, fallback: Value): Value = if (isMissing(preferred)) fallback else preferred
pure def resolved(layers: SettingLayers): Value =
  firstValue(layers.secret, firstValue(layers.direct, firstValue(layers.extra, firstValue(layers.nested, firstValue(layers.environment, firstValue(layers.variables, layers.constructorValue))))))
pure def normalizePlaintext(value: Value): Value = match value {
  | Text(v) => if (v.text == "true") BooleanValue({ enabled: true }) else if (v.text == "false") BooleanValue({ enabled: false }) else Text({ text: v.text })
  | _ => value
}
pure def lawSecretWins(layers: SettingLayers, text: str): bool = resolved({ ...layers, secret: Text({ text: text }) }) == Text({ text: text })
pure def lawFalseIsPresent(fallback: Value): bool = firstValue(BooleanValue({ enabled: false }), fallback) == BooleanValue({ enabled: false })
pure def lawZeroIsPresent(fallback: Value): bool = firstValue(NumericValue({ number: 0 }), fallback) == NumericValue({ number: 0 })
pure def lawEmptyStringIsPresent(fallback: Value): bool = firstValue(Text({ text: "" }), fallback) == Text({ text: "" })
pure def lawBooleanStringsNormalize(settingEnabled: bool): bool = normalizePlaintext(Text({ text: if (settingEnabled) "true" else "false" })) == BooleanValue({ enabled: settingEnabled })
```

### Setting and clearing align live secret and constructor slots

An existing top-level secret retains secret ownership when updated through
the ordinary setter. Clearing removes that secret, its nested snapshot,
and the constructor value. Lower-priority independently configured layers
keep their values. A secret update removes a distinct nested snapshot.
When initialization has aliased both secret containers, writing the live
container is visible through both references and preserves their identity.

```quint
pure def secretValue(value: Value): Value = match value {
  | BooleanValue(v) => Text({ text: if (v.enabled) "true" else "false" })
  | _ => value
}
pure def writable(value: Value): bool = match value { | NumericValue(v) => false | _ => true }
pure def updated(layers: SettingLayers, value: Value, secret: bool): SettingLayers =
  if (secret or not(isMissing(layers.secret)))
    { ...layers, secret: secretValue(value), nested: if (layers.nestedAliasesSecret) secretValue(value) else Missing, constructorValue: value }
  else { ...layers, direct: value, constructorValue: value }
pure def linkedSecretContainers(layers: SettingLayers): SettingLayers = { ...layers, nested: layers.secret, nestedAliasesSecret: true }
pure def lawSecretClearRemovesRevokedSnapshots(layers: SettingLayers): bool =
  isMissing(updated(layers, Missing, true).secret) and isMissing(updated(layers, Missing, true).nested) and isMissing(updated(layers, Missing, true).constructorValue)
pure def lawOrdinaryUpdateKeepsSecretOwnership(layers: SettingLayers, text: str): bool =
  not(isMissing(layers.secret)) implies updated(layers, Text({ text: text }), false).secret == Text({ text: text })
```

## Story: Isolate settings between agents and keys

> As an operator, I want to update any key of any runtime, so that changing
> one agent's setting never changes another runtime's or another key's.

A runtime whose secret containers share identity
keeps that identity when a previously absent key is created.

### The registry owns arbitrary runtime and key pairs

A missing key resolves through empty layers. Initial layers are installed
once for each pair; subsequent writes follow the setter contract above.
Secret-container linkage belongs to the whole runtime, so every existing
and future key observes it. No fixed key or runtime count is imposed.

```quint
type SettingSlot = { runtimeId: str, key: str, layers: SettingLayers }
type RuntimeSettings = { slots: List[SettingSlot], linkedRuntimes: Set[str] }
pure val initial: RuntimeSettings = { slots: List(), linkedRuntimes: Set() }
pure def hasSetting(s: RuntimeSettings, runtimeId: str, key: str): bool = s.slots.some(slot => slot.runtimeId == runtimeId and slot.key == key)
pure def settingAt(s: RuntimeSettings, runtimeId: str, key: str): SettingLayers =
  s.slots.select(slot => slot.runtimeId == runtimeId and slot.key == key).nthOr(0, { runtimeId: runtimeId, key: key, layers: if (s.linkedRuntimes.contains(runtimeId)) linkedSecretContainers(emptyLayers) else emptyLayers }).layers
pure def replaceSetting(s: RuntimeSettings, runtimeId: str, key: str, layers: SettingLayers): List[SettingSlot] =
  s.slots.select(slot => slot.runtimeId != runtimeId or slot.key != key).append({ runtimeId: runtimeId, key: key, layers: layers })
pure def canInitializeSetting(s: RuntimeSettings, runtimeId: str, key: str, layers: SettingLayers): bool = not(hasSetting(s, runtimeId, key))
pure def initializeSetting(s: RuntimeSettings, runtimeId: str, key: str, layers: SettingLayers): RuntimeSettings =
  { ...s, slots: replaceSetting(s, runtimeId, key, if (s.linkedRuntimes.contains(runtimeId)) linkedSecretContainers(layers) else { ...layers, nestedAliasesSecret: false }) }
pure def canSetSetting(s: RuntimeSettings, runtimeId: str, key: str, value: Value, secret: bool): bool = writable(value)
pure def setSetting(s: RuntimeSettings, runtimeId: str, key: str, value: Value, secret: bool): RuntimeSettings =
  { ...s, slots: replaceSetting(s, runtimeId, key, updated(settingAt(s, runtimeId, key), value, secret)) }
pure def linkSecrets(s: RuntimeSettings, runtimeId: str): RuntimeSettings =
  { slots: s.slots.listMap(slot => if (slot.runtimeId == runtimeId) { ...slot, layers: linkedSecretContainers(slot.layers) } else slot), linkedRuntimes: s.linkedRuntimes.union(Set(runtimeId)) }
pure val runtimeIdValues = Set("first", "second")
pure val keyValues = Set("TOKEN", "URL")
pure def alwaysUniqueSettingPairs(s: RuntimeSettings): bool = s.slots.every(slot => s.slots.select(other => other.runtimeId == slot.runtimeId and other.key == slot.key).length() == 1)
pure def alwaysLinkedSecretContainersAgree(s: RuntimeSettings): bool = s.slots.every(slot =>
  slot.layers.nestedAliasesSecret == s.linkedRuntimes.contains(slot.runtimeId) and (slot.layers.nestedAliasesSecret implies slot.layers.secret == slot.layers.nested))
pure def stepAtMostOneRuntimeChanges(before: RuntimeSettings, after: RuntimeSettings): bool =
  before.slots.every(left => before.slots.every(right => left.runtimeId != right.runtimeId implies
    settingAt(after, left.runtimeId, left.key) == left.layers or settingAt(after, right.runtimeId, right.key) == right.layers))
pure def stepExistingPairsRetained(before: RuntimeSettings, after: RuntimeSettings): bool = before.slots.every(slot => hasSetting(after, slot.runtimeId, slot.key))
pure def sometimesIndependentCredentials(s: RuntimeSettings): bool = s.slots.some(left => s.slots.some(right => left.runtimeId != right.runtimeId and not(isMissing(left.layers.secret)) and isMissing(right.layers.secret)))
pure def sometimesSecretCleared(s: RuntimeSettings): bool = s.slots.some(left => s.slots.some(right => left.runtimeId != right.runtimeId and isMissing(left.layers.secret) and isMissing(left.layers.constructorValue) and not(isMissing(right.layers.secret))))
pure def sometimesAliasedSecretUpdated(s: RuntimeSettings): bool = s.slots.some(slot => slot.layers.nestedAliasesSecret and not(isMissing(slot.layers.secret)) and slot.layers.nested == slot.layers.secret)
pure def sometimesTwoKeysOnOneRuntime(s: RuntimeSettings): bool = s.slots.some(left => s.slots.some(right => left.runtimeId == right.runtimeId and left.key != right.key))
```

## Story: Keep credentials sealed from the boundary inward

> As an operator, I want a credential that a package declares secret to stay
> sealed in every runtime, so that no code reads it as text and it leaves
> only to the sink its owner names.

A package declares the settings it reads as instances of the
[setting kind](../kinds/setting.md), and registering the package declares
them to its runtime before the package initializes.

### A key declared secret never reads as text

Declaring a setting secret seals its key and every alias for the runtime.
The ordinary `getSetting` refuses a sealed key with `SecretSettingRefused`,
naming the key, instead of reading it as text; every other key reads as
before. A public declaration never unseals a key another package declared
secret, so the order in which packages register cannot unseal one. The
text held under sealed keys is in the runtime's redaction set. For
redaction, core checks the process environment when its own layers supply
no text under a sealed name.

```quint
type PublicRead = RefusedSecret | Read({ value: Value })
pure def sealing(sealed: Set[str], names: Set[str], secret: bool): Set[str] = if (secret) sealed.union(names) else sealed
pure def publicRead(sealed: Set[str], key: str, layers: SettingLayers): PublicRead =
  if (sealed.contains(key)) RefusedSecret else Read({ value: normalizePlaintext(resolved(layers)) })
pure val sealedValues = Set(Set(), Set("TOKEN"))
pure val namesValues = Set(Set("TOKEN"), Set("URL", "TOKEN"))
pure def lawDeclaredSecretRefused(sealed: Set[str], names: Set[str], key: str, layers: SettingLayers): bool =
  names.contains(key) implies publicRead(sealing(sealed, names, true), key, layers) == RefusedSecret
pure def lawPublicDeclarationNeverUnseals(sealed: Set[str], names: Set[str]): bool = sealed.subseteq(sealing(sealed, names, false)) and sealing(sealed, names, false).subseteq(sealed)
pure def lawUnsealedKeyReadsAsBefore(key: str, layers: SettingLayers): bool = publicRead(Set(), key, layers) == Read({ value: normalizePlaintext(resolved(layers)) })
```

### A sealed key reaches its owner only through the owner's Schema

`getSecret` resolves a sealed key through the same layers as any other key,
then its aliases in order, then the process environment where the setting
says the process may supply it. Text that is empty once trimmed is absent.
The resolved text is held as a `SecretSettingText` and leaves core only
through `declassifyToOwner`, straight into the decode of the owner's own
input Schema, and the owner receives it wrapped in `Redacted`, which logs and
stringifies as `<redacted>`. The owner lets it out to its sink only through
its own `declassifyTo<Sink>` functions in an egress module.

```quint
type SecretSettingText = str
pure def declassifyToOwner(s: SecretSettingText): str = s
```
