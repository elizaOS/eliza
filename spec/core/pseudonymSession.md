# Per-turn pseudonym namespace

Per-turn pseudonyms of `security/pii-pseudonymizer.ts`: exact real-value and surrogate maps, normalized collision sets, retired surrogates, the learned corpus and lazily rebuilt replacers. Inputs are canonical case-folded strings. Corpus substrings are the complete substring closure of the accumulated lowercased source. The shell supplies the span decomposition, which splits out every current or retired surrogate and classifies the rest as punctuation/whitespace or real text, and candidate generation, whose output must satisfy the collision guard.

## Story: Keep substitutions reversible across repeated model calls

> As an agent, I want the same surrogate for a known value across repeated
> model calls, so that substitutions stay reversible.

New real values may collide with old surrogates, so those entries are reminted and the retired surrogate is retained as a known fictional token. Replacement tables are invalidated by every mapping change and rebuilt before use. The private defensive remint helper is retained as a pure operation, rather than an externally selectable event: current learning rejects surrogate-only incoming values and candidate generation excludes the full incoming namespace, so ordinary admission cannot manufacture that collision.

### A surrogate never reveals the real value it replaces

A surrogate never contains the real value it stands for, and shares no word with it that could identify the person, organisation or place, compared case-insensitively word by word, where a word is a run of letters, marks and digits. A word is identifying when it is drawn from the fictional first names, surnames, organisation names, cities or street names surrogates are built from; generic organisation and street suffixes, initials, and the fixed format of each kind (an `example.com` domain, a reserved number range) identify nothing and are not compared. So real "Lena Okafor" is never sent as "Lena Ivanov" or "Felix Okafor", which would show the model the real name inside its replacement. Generation always ends, because the fallback reference tried after the drawn candidates holds no identifying word and never contains the value. How text is split into words is not modelled: the model requires only that no surrogate it admits reveals its value.

```quint
const revealsValue: (str, str) => bool
pure def alwaysNoSurrogateRevealsItsValue(s: Pseudonyms): bool = s.entries.every(entry => not(revealsValue(entry.value, entry.surrogate)))
```

### Learning real values precedes publishing collision-free mappings

```quint
type LearningAtom = { text: str, punctuation: bool }
type LearningSpan = { value: str, atoms: List[LearningAtom] }
type PseudonymEntry = { value: str, surrogate: str, kind: str, valueAtoms: List[LearningAtom], ordinal: int }
type Pseudonyms = { entries: List[PseudonymEntry], knownSpans: List[LearningSpan], knownValues: Set[str], corpusSubstrings: Set[str], retired: Set[str], dirty: bool, mappingVersion: int, replacerVersion: int }
pure val initial: Pseudonyms = { entries: List(), knownSpans: List(), knownValues: Set(), corpusSubstrings: Set(), retired: Set(), dirty: true, mappingVersion: 0, replacerVersion: -1 }
pure val valueValues = Set("personA", "personB", "aliasA", "aliasA apartment")
pure val surrogateValues = Set("aliasA", "aliasB", "aliasC", "aliasD")
pure val atomsValues = Set(List({ text: "aliasA", punctuation: false }), List({ text: "personA", punctuation: false }))
pure val kindValues = Set("person", "email")
pure val spansValues = Set(List({ value: "personA", atoms: List({ text: "personA", punctuation: false }) }), List({ value: "aliasA", atoms: List({ text: "aliasA", punctuation: false }) }), List({ value: "aliasA apartment", atoms: List({ text: "aliasA", punctuation: false }, { text: " apartment", punctuation: false }) }), List({ value: "(aliasA)", atoms: List({ text: "(", punctuation: true }, { text: "aliasA", punctuation: false }, { text: ")", punctuation: true }) }))
pure val tokensValues = Set(Set(), Set("personA"), Set("aliasA"))
pure def knownSurrogate(s: Pseudonyms, token: str): bool = s.retired.contains(token) or s.entries.some(entry => entry.surrogate == token)
pure def onlySurrogates(s: Pseudonyms, span: LearningSpan): bool = span.atoms.some(atom => knownSurrogate(s, atom.text)) and span.atoms.every(atom => atom.punctuation or knownSurrogate(s, atom.text))
pure def canLearn(s: Pseudonyms, spans: List[LearningSpan], tokens: Set[str]): bool = spans.every(span => span.value != "" and span.atoms.length() > 0)
pure def learn(s: Pseudonyms, spans: List[LearningSpan], tokens: Set[str]): Pseudonyms = {
  val accepted = spans.select(span => not(onlySurrogates(s, span)))
  { ...s, knownSpans: accepted.foldl(s.knownSpans, (known, span) => if (known.some(existing => existing.value == span.value)) known else known.append(span)), knownValues: accepted.foldl(s.knownValues, (values, span) => values.union(Set(span.value))), corpusSubstrings: s.corpusSubstrings.union(tokens), dirty: true }
}
pure def lawSurrogateOnlySpansAreSkipped(s: Pseudonyms, spans: List[LearningSpan], tokens: Set[str]): bool = spans.every(span => onlySurrogates(s, span)) implies (learn(s, spans, tokens).knownValues.subseteq(s.knownValues) and s.knownValues.subseteq(learn(s, spans, tokens).knownValues))
pure def candidateAvailable(s: Pseudonyms, value: str, surrogate: str): bool = surrogate != "" and not(revealsValue(value, surrogate)) and not(s.knownValues.contains(surrogate)) and not(s.corpusSubstrings.contains(surrogate)) and not(s.entries.some(entry => entry.surrogate == surrogate)) and not(s.knownSpans.some(span => span.atoms.some(atom => atom.text == surrogate)))
pure def canAssignPseudonym(s: Pseudonyms, value: str, surrogate: str, kind: str): bool = s.knownValues.contains(value) and s.knownSpans.some(span => span.value == value) and not(s.entries.some(entry => entry.value == value or entry.valueAtoms.some(atom => atom.text == surrogate))) and candidateAvailable(s, value, surrogate) and kind != ""
pure def assignPseudonym(s: Pseudonyms, value: str, surrogate: str, kind: str): Pseudonyms = { ...s, entries: s.entries.append({ value: value, surrogate: surrogate, kind: kind, valueAtoms: s.knownSpans.select(span => span.value == value).nthOr(0, { value: "", atoms: List() }).atoms, ordinal: s.entries.length() }), mappingVersion: s.mappingVersion + 1, dirty: true }
pure def remintEligible(s: Pseudonyms, value: str, surrogate: str): bool = s.entries.some(entry => entry.value == value and s.knownValues.contains(entry.surrogate)) and candidateAvailable(s, value, surrogate)
pure def addRetiredSurrogate(retired: Set[str], entry: PseudonymEntry): Set[str] = retired.union(Set(entry.surrogate))
pure def retiredAfterRemint(s: Pseudonyms, value: str): Set[str] = s.entries.select(entry => entry.value == value).foldl(s.retired, (retired, entry) => addRetiredSurrogate(retired, entry))
pure def remintValue(value: str, surrogate: str, s: Pseudonyms): Pseudonyms = { ...s, entries: s.entries.listMap(entry => if (entry.value == value) { ...entry, surrogate: surrogate } else entry), retired: retiredAfterRemint(s, value), mappingVersion: s.mappingVersion + 1, dirty: true }
pure def lawRemintPreservesBijection(s: Pseudonyms, value: str, surrogate: str): bool = alwaysMapsAreBijective(s) and remintEligible(s, value, surrogate) implies alwaysMapsAreBijective(remintValue(value, surrogate, s))
pure def lawRemintRetainsOldToken(s: Pseudonyms, value: str, surrogate: str): bool = remintEligible(s, value, surrogate) implies s.entries.every(entry => entry.value != value or remintValue(value, surrogate, s).retired.contains(entry.surrogate))
pure def collisionFree(s: Pseudonyms): bool = s.entries.every(entry => not(s.knownValues.contains(entry.surrogate)))
pure def canRebuild(s: Pseudonyms): bool = s.dirty and collisionFree(s)
pure def rebuild(s: Pseudonyms): Pseudonyms = { ...s, dirty: false, replacerVersion: s.mappingVersion }
```

### Replacement and restoration share the exact current mapping

This rule specifies token-level substitution after boundary-aware longest-match detection. The direct `restoreToken` helper reads one mapping; actual `restoreAtoms` repeatedly expands nested current-surrogate references for at most the number of entries, matching the source fixed-point bound. Complete atomization retains every literal fragment. Candidate exclusion from all learned atoms keeps the dependency order acyclic. Discovered by the proof: each insertion ordinal is within the entry count, so an acyclic expansion cannot need more passes than there are entries. Regex compilation and span extraction preserve these mappings and consume no independent authoritative state. A retired surrogate is excluded from relearning as a person.

```quint
pure val noEntry: PseudonymEntry = { value: "", surrogate: "", kind: "", valueAtoms: List(), ordinal: -1 }
pure def substituteToken(s: Pseudonyms, value: str): str = s.entries.select(entry => entry.value == value).nthOr(0, { ...noEntry, surrogate: value }).surrogate
pure def restoreToken(s: Pseudonyms, surrogate: str): str = s.entries.select(entry => entry.surrogate == surrogate).nthOr(0, { ...noEntry, value: surrogate }).value
pure def expandAtom(s: Pseudonyms, resolved: List[LearningAtom], atom: LearningAtom): List[LearningAtom] = if (s.entries.some(entry => entry.surrogate == atom.text)) resolved.concat(s.entries.select(entry => entry.surrogate == atom.text).nthOr(0, noEntry).valueAtoms) else resolved.append(atom)
pure def restorePass(s: Pseudonyms, atoms: List[LearningAtom]): List[LearningAtom] = atoms.foldl(List(), (result, atom) => expandAtom(s, result, atom))
pure def restoreAtoms(s: Pseudonyms, atoms: List[LearningAtom]): List[LearningAtom] = s.entries.foldl(atoms, (resolvedAtoms, passEntry) => restorePass(s, resolvedAtoms))
pure def alwaysRestorationDependenciesAreAcyclic(s: Pseudonyms): bool = s.entries.every(entry => entry.ordinal >= 0 and entry.ordinal < s.entries.length() and entry.valueAtoms.every(atom => s.entries.every(dependency => dependency.surrogate != atom.text or dependency.ordinal < entry.ordinal)))
pure def lawRestorationReachesRealText(s: Pseudonyms, atoms: List[LearningAtom]): bool = alwaysRestorationDependenciesAreAcyclic(s) implies restoreAtoms(s, atoms).every(atom => not(s.entries.some(entry => entry.surrogate == atom.text)))
pure def replacersUsable(s: Pseudonyms): bool = not(s.dirty) and s.replacerVersion == s.mappingVersion and collisionFree(s)
pure def alwaysMappingVersionsAreValid(s: Pseudonyms): bool = s.mappingVersion >= 0 and s.replacerVersion >= -1 and s.replacerVersion <= s.mappingVersion
pure def alwaysMapsAreBijective(s: Pseudonyms): bool = s.entries.every(entry => s.entries.select(other => other.value == entry.value).length() == 1 and s.entries.select(other => other.surrogate == entry.surrogate).length() == 1)
pure def alwaysCleanReplacersAreCurrent(s: Pseudonyms): bool = s.dirty or s.replacerVersion == s.mappingVersion
pure def lawEntryRoundTrips(s: Pseudonyms, value: str): bool = not(alwaysMapsAreBijective(s)) or not(s.entries.some(entry => entry.value == value)) or restoreToken(s, substituteToken(s, value)) == value
pure def sometimesMappingsAreReady(s: Pseudonyms): bool = s.entries.length() > 0 and collisionFree(s) and not(s.dirty)
```
