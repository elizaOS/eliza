# Secret placeholder session

Secret placeholders of `security/secret-swap.ts`. One session owns a fresh nonce and a bijection from exact secret values to placeholders; compiled replacement and containment patterns are caches of those values. `SecretText.characters` is the code-point sequence of `value`, and the input boundary supplies Unicode letter/number/underscore and whitespace classes and UTF-16 widths. A placeholder is distinct from a [pseudonym](./pseudonymSession.md) and is restored only at authorized local boundaries.

## Story: Restore known placeholders while keeping credentials out of replies

> As an agent, I want known credential and contact values replaced with
> stable session placeholders, so that credentials stay out of replies while
> handler arguments are restored exactly.

Restoring handler arguments resolves known placeholders exactly and optionally rejects unresolved placeholders from this session. User-visible replies may restore personal contacts, while credential values and overlapping protected values remain redacted.

### Every new secret has one stable placeholder in its session

Discovered by the proof: an empty session nonce has no registered entries, so a new nonce can never change the identity of an existing placeholder.

```quint
type SecretValue = str
type SecretDecision = bool
type SecretOffset = int
type SecretChar = { symbol: SecretValue, word: bool, space: bool, units: int }
type SecretCharacters = List[SecretChar]
type SecretText = { value: SecretValue, characters: SecretCharacters }
type SecretEntry = { value: SecretValue, characters: SecretCharacters, placeholder: str, nonce: str, userReadable: SecretDecision, replyProtected: SecretDecision }
type SecretEntries = List[SecretEntry]
type SecretValues = Set[SecretValue]
type SecretTexts = List[SecretText]
pure val outsideChar: SecretChar = { symbol: "", word: false, space: true, units: 0 }
type PrefixCheck = { index: SecretOffset, matched: SecretDecision }
pure def literalAt(text: List[SecretChar], pattern: List[SecretChar], startIndex: int): SecretDecision = pattern.foldl({ index: startIndex, matched: true }, (checked, character) => { index: checked.index + 1, matched: checked.matched and text.nthOr(checked.index, outsideChar).symbol == character.symbol }).matched
pure def patternAt(text: List[SecretChar], pattern: List[SecretChar], startIndex: int): SecretDecision = {
  val before = text.nthOr(startIndex - 1, outsideChar)
  val after = text.nthOr(startIndex + pattern.length(), outsideChar)
  val longPattern = pattern.foldl(0, (unitTotal, character) => unitTotal + character.units) >= 8
  val wordPattern = pattern.some(character => character.word)
  pattern.length() > 0 and startIndex >= 0 and startIndex + pattern.length() <= text.length() and literalAt(text, pattern, startIndex) and (longPattern or (if (wordPattern) not(before.word) and not(after.word) else before.space and after.space))
}
pure def containsPattern(text: List[SecretChar], pattern: List[SecretChar]): SecretDecision = text.foldl({ index: 0, matched: false }, (checked, character) => { index: checked.index + 1, matched: checked.matched or patternAt(text, pattern, checked.index) }).matched
pure def overlaps(left: List[SecretChar], right: List[SecretChar]): SecretDecision = containsPattern(left, right) or containsPattern(right, left)
type Secrets = { nonce: str, entries: SecretEntries, protectedValues: SecretValues, protectedTexts: SecretTexts, replacementCached: SecretValues, containmentCached: SecretValues }
pure val initial: Secrets = { nonce: "", entries: List(), protectedValues: Set(), protectedTexts: List(), replacementCached: Set(), containmentCached: Set() }
pure val nonceValues = Set("sessionA", "sessionB")
pure val sourceValues = Set(
  { value: "alex", characters: List({ symbol: "a", word: true, space: false, units: 1 }, { symbol: "l", word: true, space: false, units: 1 }, { symbol: "e", word: true, space: false, units: 1 }, { symbol: "x", word: true, space: false, units: 1 }) },
  { value: "alex-key", characters: List({ symbol: "a", word: true, space: false, units: 1 }, { symbol: "l", word: true, space: false, units: 1 }, { symbol: "e", word: true, space: false, units: 1 }, { symbol: "x", word: true, space: false, units: 1 }, { symbol: "-", word: false, space: false, units: 1 }, { symbol: "k", word: true, space: false, units: 1 }, { symbol: "e", word: true, space: false, units: 1 }, { symbol: "y", word: true, space: false, units: 1 }) }
)
pure val valueValues = Set("alex", "alex-key")
pure val placeholderValues = Set("placeholderA", "placeholderB")
pure def canStart(s: Secrets, nonce: str): bool = s.nonce == "" and nonce != ""
pure def start(s: Secrets, nonce: str): Secrets = { ...s, nonce: nonce }
pure def declassifyLearnable(s: Secrets, source: SecretText, placeholder: str, userReadable: bool, replyProtected: bool): bool = s.nonce != "" and source.value != "" and source.characters.length() > 0 and source.characters.every(character => character.symbol != "" and (character.units == 1 or character.units == 2)) and placeholder != "" and not(s.entries.some(entry => entry.value == source.value or entry.placeholder == placeholder))
pure def canLearn(s: Secrets, source: SecretText, placeholder: str, userReadable: bool, replyProtected: bool): bool = declassifyLearnable(s, source, placeholder, userReadable, replyProtected)
pure def learn(s: Secrets, source: SecretText, placeholder: str, userReadable: bool, replyProtected: bool): Secrets = { ...s, entries: s.entries.append({ value: source.value, characters: source.characters, placeholder: placeholder, nonce: s.nonce, userReadable: userReadable, replyProtected: replyProtected }), protectedValues: if (replyProtected) s.protectedValues.union(Set(source.value)) else s.protectedValues, protectedTexts: if (replyProtected) appendProtectedSource(source, s.protectedTexts) else s.protectedTexts }
pure def declassifyKnownValue(s: Secrets, value: str): bool = s.entries.some(entry => entry.value == value)
pure def canCacheReplacement(s: Secrets, value: str): bool = declassifyKnownValue(s, value)
pure def cacheReplacement(s: Secrets, value: str): Secrets = { ...s, replacementCached: s.replacementCached.union(Set(value)) }
pure def cacheContainment(s: Secrets, value: str): Secrets = { ...s, containmentCached: s.containmentCached.union(Set(value)) }
pure def declassifyProtectable(s: Secrets, source: SecretText): bool = source.value != "" and source.characters.length() > 0 and source.characters.every(character => character.symbol != "" and (character.units == 1 or character.units == 2))
pure def appendProtectedSource(source: SecretText, entries: SecretTexts): SecretTexts = entries.append(source)
pure def canProtectValue(s: Secrets, source: SecretText): bool = declassifyProtectable(s, source)
pure def protectValue(s: Secrets, source: SecretText): Secrets = { ...s, protectedValues: s.protectedValues.union(Set(source.value)), protectedTexts: if (s.protectedValues.contains(source.value)) s.protectedTexts else appendProtectedSource(source, s.protectedTexts) }
pure def alwaysSecretMapsAreBijective(s: Secrets): bool = s.entries.every(entry => entry.nonce == s.nonce and s.entries.select(other => other.value == entry.value).length() == 1 and s.entries.select(other => other.placeholder == entry.placeholder).length() == 1)
pure def alwaysUnstartedSessionHasNoEntries(s: Secrets): bool = s.nonce == "" implies s.entries.length() == 0
pure def alwaysReplacementCacheComesFromValues(s: Secrets): bool = s.replacementCached.forall(value => s.entries.some(entry => entry.value == value))
```

### Restoration distinguishes unknown foreign text from unresolved current-session placeholders

The explicit restoration declassifiers release known values only to the local handler restoration boundary or the permitted user-reply path. `declassifyLearnable`, `declassifyKnownValue` and `declassifyProtectable` release only the source API's admission/membership booleans; internal matching and stored text remain secret-typed. The parser supplies `currentSessionPlaceholder` only when the placeholder's nonce matches the session. An unresolved current-session placeholder may remain text in permissive mode and fails explicit strict restoration. User reply restoration emits the fixed redaction marker for credentials or protected contacts.

```quint
type Restored = { text: str, rejected: bool }
pure val emptyEntry: SecretEntry = { value: "", characters: List(), placeholder: "", nonce: "", userReadable: false, replyProtected: true }
pure def declassifyRestoreText(s: Secrets, placeholder: str): str = {
  val found = s.entries.select(entry => entry.placeholder == placeholder)
  if (found.length() == 1) found.nthOr(0, emptyEntry).value else placeholder
}
pure def declassifyUnknownPlaceholder(s: Secrets, placeholder: str, currentSessionPlaceholder: bool, strict: bool): bool = s.entries.select(entry => entry.placeholder == placeholder).length() == 0 and currentSessionPlaceholder and strict
pure def restore(s: Secrets, placeholder: str, currentSessionPlaceholder: bool, strict: bool): Restored = { text: declassifyRestoreText(s, placeholder), rejected: declassifyUnknownPlaceholder(s, placeholder, currentSessionPlaceholder, strict) }
pure def declassifyReplyToken(s: Secrets, placeholder: str): str = {
  val found = s.entries.select(entry => entry.placeholder == placeholder).nthOr(0, emptyEntry)
  if (found.value != "" and found.userReadable and not(found.replyProtected) and not(s.protectedTexts.some(protectedText => overlaps(found.characters, protectedText.characters)))) found.value else "[redacted credential]"
}
pure def lawProtectedReplyIsRedacted(s: Secrets, placeholder: str): bool = (alwaysSecretMapsAreBijective(s) and s.entries.some(entry => entry.placeholder == placeholder and entry.replyProtected)) implies declassifyReplyToken(s, placeholder) == "[redacted credential]"
pure def lawOverlappingProtectedReplyIsRedacted(s: Secrets, placeholder: str): bool = alwaysSecretMapsAreBijective(s) and s.entries.some(entry => entry.placeholder == placeholder and s.protectedTexts.some(protectedText => overlaps(entry.characters, protectedText.characters))) implies declassifyReplyToken(s, placeholder) == "[redacted credential]"
pure def sometimesSecretLearned(s: Secrets): bool = s.entries.length() > 0 and s.protectedValues.size() > 0
```

### A conversation with stable references gives a value the same reference in every turn, and restores only references its session wrote

Whenever secret swap is on (`ELIZA_SECRET_SWAP_ENABLED`), the runtime
holds one random key in memory for its life, never stored or logged, and
each conversation's sessions derive from that key and the conversation's
room both the nonce and each value's number, from a keyed SHA-256 of the
value rather than the order a session met it, so an earlier turn's text
stays byte-identical and a provider can reuse the prompt prefix. The
conversation's pseudonym salt is a digest under its own label. A call
outside a conversation, or with secret swap off, draws a fresh nonce and
numbers values in order. Because a reference now outlives its session,
restoration and the unresolved check accept only references the current
session wrote into text: one that arrives in input the session did not
write stays text. With stable references, a request with a user message
keeps its system prompt byte-identical and appends the contact-reference
guidance together with the kinds of the contact references its messages or
system prompt show at the end of its latest user message. A reference that only a
tool's definition or a response schema carries is not listed: the model
would read it as belonging to whoever the person named.

```quint
type ReferenceSource = FreshNonce | ConversationKey({ derived: str })
pure def referenceNonce(referenceSource: ReferenceSource, fresh: str): str = match referenceSource { | ConversationKey(k) => k.derived | FreshNonce => fresh }
pure def referenceNumber(referenceSource: ReferenceSource, order: int, digested: int): int = match referenceSource { | ConversationKey(k) => digested | FreshNonce => order }
pure def referenceRestorable(references: Set[str], reference: str): bool = references.contains(reference)
pure val referenceSourceValues = Set(FreshNonce, ConversationKey({ derived: "k1" }))
pure def lawAStableNumberIgnoresTheOrderValuesArrive(derived: str, earlier: int, later: int, digested: int): bool =
  referenceNumber(ConversationKey({ derived: derived }), earlier, digested) == referenceNumber(ConversationKey({ derived: derived }), later, digested)
pure def lawAStableNonceIsTheSameInEverySession(derived: str, one: str, other: str): bool =
  referenceNonce(ConversationKey({ derived: derived }), one) == referenceNonce(ConversationKey({ derived: derived }), other)
pure def lawOnlyAWrittenReferenceRestores(references: Set[str], reference: str): bool =
  referenceRestorable(references, reference) implies references.contains(reference)
```

### A reserved example contact in a tool definition or response schema stays as written

A model request's `tools` and `responseSchema` are authored text, and a
schema description documents a format with an example such as
`+1 415 555 0100`. A phone number in the fictional range 555-0100 to
555-0199 (with or without an area code and country code 1), or an email
address at `example.com`, `example.org` or `example.net` or under
`.example`, `.test`, `.invalid` or `.localhost`, belongs to nobody: it is
never learned from an authored field nor replaced in one, so a definition's
bytes do not change with the session's nonce or with what the conversation
mentions. A field of the request outside the conversation (`messages`,
`prompt`, `system`, `promptSegments`) treats such an example the same way,
so the request lists a contact only when the conversation carries it. Every
other value, a real number or address written in a definition included, is
learned and replaced wherever it is written.

```quint
type SwapField = AuthoredField | ConversationField | OtherRequestField
pure def keepsExamples(part: SwapField): bool = part != ConversationField
pure def contactSwapped(part: SwapField, reservedExample: bool): bool = not(reservedExample and keepsExamples(part))
pure val partValues = Set(AuthoredField, ConversationField, OtherRequestField)
pure def lawAReservedExampleOutsideTheConversationStaysAsWritten(part: SwapField): bool = part != ConversationField implies not(contactSwapped(part, true))
pure def lawARealContactIsSwappedEverywhere(part: SwapField): bool = contactSwapped(part, false)
pure def lawTheConversationSwapsEveryContact(reservedExample: bool): bool = contactSwapped(ConversationField, reservedExample)
```

### Egress restores pseudonyms before placeholders, and recognition never reads a placeholder

Ingress replaces a credential or contact value with its placeholder first
and names with pseudonyms second. The local recogniser reads each of the
session's placeholders as blanks of the same length, so it never learns a
placeholder as a name: the model keeps the placeholder and is told its
kind. Every egress undoes the layers in reverse order: the action execution
boundary restores pseudonyms and then placeholders, strictly, and a
connector send to a target restores pseudonyms and then applies the secret
reply policy. A phone or email target that a pseudonym carried therefore
reaches the handler as its value, never as a placeholder the phone and
email validators refuse.

```quint
type PrivacyLayer = PlaceholderLayer | PseudonymLayer
pure val ingressLayers: List[PrivacyLayer] = List(PlaceholderLayer, PseudonymLayer)
pure val egressLayers: List[PrivacyLayer] = List(PseudonymLayer, PlaceholderLayer)
type CarriedTarget = { value: str, placeholder: str, pseudonym: str }
pure val carriedValues = Set(
  { value: "+15550100", placeholder: "__ELIZA_CONTACT_n_1__", pseudonym: "Aria Larsson" },
  { value: "ann@example.com", placeholder: "__ELIZA_CONTACT_n_2__", pseudonym: "Esme Weber" }
)
pure def carriedIsDistinct(carried: CarriedTarget): bool = carried.value != "" and carried.placeholder != "" and carried.pseudonym != "" and carried.value != carried.placeholder and carried.value != carried.pseudonym and carried.placeholder != carried.pseudonym
pure def recognisedText(carried: CarriedTarget, masked: bool): str = if (masked) "" else carried.placeholder
pure def ingressLayer(carried: CarriedTarget, masked: bool, shown: str, layer: PrivacyLayer): str =
  if (layer == PlaceholderLayer) (if (shown == carried.value) carried.placeholder else shown)
  else (if (shown != "" and shown == recognisedText(carried, masked)) carried.pseudonym else shown)
pure def egressLayer(carried: CarriedTarget, masked: bool, shown: str, layer: PrivacyLayer): str =
  if (layer == PseudonymLayer) (if (not(masked) and shown == carried.pseudonym) carried.placeholder else shown)
  else (if (shown == carried.placeholder) carried.value else shown)
pure def ingressOf(carried: CarriedTarget, masked: bool): str = ingressLayers.foldl(carried.value, (shown, layer) => ingressLayer(carried, masked, shown, layer))
pure def egressOf(carried: CarriedTarget, masked: bool, shown: str): str = egressLayers.foldl(shown, (restored, layer) => egressLayer(carried, masked, restored, layer))
pure def lawEgressRestoresTheCarriedValue(carried: CarriedTarget, masked: bool): bool =
  carriedIsDistinct(carried) implies egressOf(carried, masked, ingressOf(carried, masked)) == carried.value
pure def lawTheModelKeepsTheMaskedPlaceholder(carried: CarriedTarget): bool =
  carriedIsDistinct(carried) implies ingressOf(carried, true) == carried.placeholder
```

### Every reply the owner sees is restored by the session that wrote its references

A model call keeps the sessions it writes references with in the scope it
runs in, and a call outside any scope writes with fresh sessions that no
boundary holds afterwards, so nothing could ever restore its references.
Every reply the owner sees is therefore composed in a scope that holds its
writer: a turn of a conversation, the completion of a device read (in its
conversation's scope, so its references are that conversation's), and a
drafted reply to a text (in a scope of its own). Before the reply is
streamed, settled, stored, spoken or returned, that scope's reply policy
applies: pseudonyms are restored first, then each contact reference the
session wrote becomes its value, and a credential, a protected contact or a
reference at the session's nonce that it did not write becomes the fixed
redaction marker. A reference at any other session's nonce stays as
written: it is never resolved against a session that did not write it.

```quint
type ReplyPath = TurnReply | ReadCompletionReply | DraftedReply
type ReferenceKind = ContactReference | CredentialReference | ProtectedContactReference | UnwrittenReference
type OwnerShown = ShownValue | ShownRedacted | ShownAsWritten
type CallScope = NoScope | HeldScope({ session: str })
pure def writingSession(scope: CallScope, fresh: str): str = match scope { | HeldScope(h) => h.session | NoScope => fresh }
pure def restoringSession(scope: CallScope): str = match scope { | HeldScope(h) => h.session | NoScope => "" }
pure def replyScope(path: ReplyPath, conversation: str, fresh: str): CallScope = match path {
  | DraftedReply => HeldScope({ session: fresh })
  | _ => HeldScope({ session: conversation })
}
pure def ownerShown(kind: ReferenceKind, writerSession: str, restoring: str): OwnerShown =
  if (writerSession == "" or writerSession != restoring) ShownAsWritten
  else if (kind == ContactReference) ShownValue
  else ShownRedacted
pure def shownOnPath(path: ReplyPath, kind: ReferenceKind, conversation: str, fresh: str): OwnerShown = {
  val scope = replyScope(path, conversation, fresh)
  ownerShown(kind, writingSession(scope, fresh), restoringSession(scope))
}
pure val conversationValues = Set("", "room")
pure val freshValues = Set("", "fresh")
pure val writerSessionValues = Set("", "room", "fresh")
pure val restoringValues = Set("", "room", "fresh")
pure def lawEveryReplyPathShowsAContactAsItsValue(path: ReplyPath, conversation: str, fresh: str): bool =
  (conversation != "" and fresh != "") implies shownOnPath(path, ContactReference, conversation, fresh) == ShownValue
pure def lawNoReplyPathShowsACredential(path: ReplyPath, conversation: str, fresh: str): bool =
  shownOnPath(path, CredentialReference, conversation, fresh) != ShownValue
pure def lawAnUnrestorableReferenceAtThisNonceIsRedacted(kind: ReferenceKind, restoring: str): bool =
  (restoring != "" and kind != ContactReference) implies ownerShown(kind, restoring, restoring) == ShownRedacted
pure def lawAForeignReferenceStaysAsWritten(kind: ReferenceKind, writerSession: str, restoring: str): bool =
  writerSession != restoring implies ownerShown(kind, writerSession, restoring) == ShownAsWritten
pure def lawOnlyTheWritingSessionShowsAValue(kind: ReferenceKind, writerSession: str, restoring: str): bool =
  ownerShown(kind, writerSession, restoring) == ShownValue implies (writerSession != "" and writerSession == restoring and kind == ContactReference)
pure def lawACallOutsideAScopeIsRestoredByNoSession(kind: ReferenceKind, fresh: str): bool =
  ownerShown(kind, writingSession(NoScope, fresh), restoringSession(NoScope)) == ShownAsWritten
```

### A map coordinate never becomes a contact reference

A phone-shaped digit run is a map coordinate, and stays as it is, when it
lies inside a Maps card (the `[MAPSCARD]` marker and the one complete JSON
line after it), follows a latitude or longitude key, or is a single decimal
with at least four fractional digits that follows a minus sign, sits beside
the other half of a coordinate pair, has a geographic word within the 160
characters before it, or is followed on the same line by a degree sign and
a single cardinal direction, with optional spaces or tabs before the sign
and before the direction. In degree notation, the magnitude is at most 90
for N or S and at most 180 for E or W. A card marker with no complete JSON
line after it exempts nothing, so a number the owner writes after a truncated
card is still a phone number.
Every other phone-shaped run is a phone number, which the session swaps for
a contact reference.

```quint
type DegreeAxis = LatitudeAxis | LongitudeAxis
type DegreeMagnitude = { axis: DegreeAxis, wholeDegrees: int, fractionNonzero: bool }
type PhoneShapedContext = InMapsCard | AfterCoordinateKey | SignedDecimal | PairedDecimal | GeoWordDecimal | DegreeDecimal(DegreeMagnitude) | AfterOpenCardMarker | PlainText
pure val phoneContextValues = Set(
  InMapsCard, AfterCoordinateKey, SignedDecimal, PairedDecimal, GeoWordDecimal, AfterOpenCardMarker, PlainText,
  DegreeDecimal({ axis: LatitudeAxis, wholeDegrees: 89, fractionNonzero: true }),
  DegreeDecimal({ axis: LatitudeAxis, wholeDegrees: 90, fractionNonzero: false }),
  DegreeDecimal({ axis: LatitudeAxis, wholeDegrees: 90, fractionNonzero: true }),
  DegreeDecimal({ axis: LongitudeAxis, wholeDegrees: 139, fractionNonzero: true }),
  DegreeDecimal({ axis: LongitudeAxis, wholeDegrees: 180, fractionNonzero: false }),
  DegreeDecimal({ axis: LongitudeAxis, wholeDegrees: 180, fractionNonzero: true }),
  DegreeDecimal({ axis: LongitudeAxis, wholeDegrees: 181, fractionNonzero: false })
)
pure def degreeMagnitudeFits(axis: DegreeAxis, wholeDegrees: int, fractionNonzero: bool): bool = {
  val limit = if (axis == LatitudeAxis) 90 else 180
  wholeDegrees >= 0 and (wholeDegrees < limit or (wholeDegrees == limit and not(fractionNonzero)))
}
pure def mapCoordinate(phoneContext: PhoneShapedContext): bool = match phoneContext {
  | DegreeDecimal(d) => degreeMagnitudeFits(d.axis, d.wholeDegrees, d.fractionNonzero)
  | _ => phoneContext != PlainText and phoneContext != AfterOpenCardMarker
}
pure def detectedPhone(phoneContext: PhoneShapedContext): bool = not(mapCoordinate(phoneContext))
pure def lawACoordinateNeverBecomesAContact(phoneContext: PhoneShapedContext): bool = mapCoordinate(phoneContext) implies not(detectedPhone(phoneContext))
pure def lawAnOpenCardMarkerHidesNoPhone(phoneContext: PhoneShapedContext): bool = (phoneContext == AfterOpenCardMarker or phoneContext == PlainText) implies detectedPhone(phoneContext)
```
