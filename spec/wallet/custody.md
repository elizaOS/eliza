# Wallet custody

The wallet's keys are made on the device that runs the agent and stay
there. This model holds which accounts the wallet has and whether the
owner has it switched on. The keys are sealed beside it and stay out of the
model, logs, the renderer and the agent's context. A native presentation can
reveal the selected account's key after fresh owner authentication.

## Story: Hold my own keys on my device

> As the owner, I want my wallet made on my device and sealed there, so
> that I can back up a key when I authenticate on the device and nobody else
> can read or change one.

### Only the owner makes the wallet, once, with an account for each family

Making a wallet draws one EVM key and one Solana key from the system's
random source and seals both under the launch's storage key before either
address is shown. A host that gave no storage key holds no wallet. The
agent, a route caller without the owner's launch, and a second request
cannot make one. A new wallet starts switched on. Once made, the original
accounts never change.

```quint
type Party = Owner | Agent
type Custody = { held: bool, evmAccount: str, solanaAccount: str, on: bool }
pure val initial: Custody = { held: false, evmAccount: "", solanaAccount: "", on: false }
pure def canAdopt(c: Custody, evmAccount: str, solanaAccount: str, sealed: bool, by: Party): bool =
  not(c.held) and by == Owner and sealed and evmAccount != "" and solanaAccount != ""
pure def adopt(c: Custody, evmAccount: str, solanaAccount: str, sealed: bool, by: Party): Custody =
  { held: true, evmAccount: evmAccount, solanaAccount: solanaAccount, on: true }
pure val evmAccountValues = Set("", "0xA1")
pure val solanaAccountValues = Set("", "So1")
pure def alwaysAHeldWalletNamesBothAccounts(c: Custody): bool =
  (c.held iff c.evmAccount != "") and (c.held iff c.solanaAccount != "")
pure def stepHeldAccountsNeverChange(before: Custody, after: Custody): bool =
  before.held implies (after.held and after.evmAccount == before.evmAccount and after.solanaAccount == before.solanaAccount)
pure def sometimesTheWalletIsHeld(c: Custody): bool = c.held
```

### The owner switches the wallet off and on, and off means nothing is read or signed

A wallet that is off gives the agent no wallet action and no wallet
information, signs nothing and reads no chain. The sealed keys and the
accounts stay as they were, so switching it on brings the same wallet back.
Only the owner switches it.

```quint
pure def canSwitchWallet(c: Custody, wanted: bool, by: Party): bool = c.held and by == Owner and c.on != wanted
pure def switchWallet(c: Custody, wanted: bool, by: Party): Custody = { ...c, on: wanted }
pure def walletServes(c: Custody): bool = c.held and c.on
pure def alwaysOnlyAHeldWalletIsOn(c: Custody): bool = c.on implies c.held
pure def lawOnlyTheOwnerMakesTheWallet(c: Custody, evmAccount: str, solanaAccount: str, sealed: bool, by: Party): bool =
  canAdopt(c, evmAccount, solanaAccount, sealed, by) implies (by == Owner and sealed)
pure def lawOnlyTheOwnerSwitchesTheWallet(c: Custody, wanted: bool, by: Party): bool =
  canSwitchWallet(c, wanted, by) implies by == Owner
pure def sometimesTheWalletIsOff(c: Custody): bool = c.held and not(c.on)
pure val eval_witness_sometimesTheWalletIsOff = (("adopt", "0xA1", "So1", true, Owner), ("switchWallet", false, Owner))
```

### The wallet can sign only when its opened keys match the held accounts

When the launch key cannot open the sealed record, or the record opens to
different addresses, the wallet does not offer signing. It may still show
its held public addresses and read their balances while switched on. Before
signing an approved transfer, the wallet opens the key held for the exact
reviewed account and verifies the signer derives that address. Both the
original account and an explicitly selected imported account can be read
and sign while the wallet serves. An unknown address is refused.

```quint
pure def heldAccountsMatch(c: Custody, evm: str, solana: str): bool =
  c.held and c.evmAccount == evm and c.solanaAccount == solana

pure def reviewedSenderMatches(reviewed: str, signer: str): bool = reviewed != "" and reviewed == signer

pure def walletAccountHeld(c: Custody, family: str, address: str, imported: bool): bool =
  walletServes(c) and address != "" and (family == "evm" or family == "solana") and
    (imported or (family == "evm" and address == c.evmAccount) or (family == "solana" and address == c.solanaAccount))
```

### A held key is revealed only for the exact account on a fresh native approval

A verified, one-use native approval allows the wallet to show the requested
account's private key while that wallet serves and its exact sealed key can
be opened. Ethereum exports the 32-byte scalar in hex. Solana exports the
64-byte CLI keypair as a JSON array. Only the supervising native presentation
gets the result. The operation neither creates nor changes a wallet.

```quint
pure def nativeExportAllowed(c: Custody, approved: bool, family: str, address: str, imported: bool): bool =
  approved and walletAccountHeld(c, family, address, imported)
```

### An authorized import adds one immutable key for its confirmed address

An import names the exact private key and an address the owner confirmed
in a native flow. The trusted wallet host must authorize the attempt, and
only a wallet that is held and switched on accepts one. The wallet derives
the address and stores the key only if it matches. An EVM key must be a
valid 32-byte scalar. A Solana CLI keypair must have a valid seed and the
public key it derives. Reimporting the same address keeps its
existing sealed record. Only a missing address slot may receive a new
record. An unreadable slot is left alone and does not count as a completed
import. The original two accounts are never replaced and remain the
defaults for balances and transfers. Every imported key stays
sealed under its wallet, chain family and address. The signed-in owner can
find the addresses of readable imported records in wallet status after
restarting the agent. An unreadable imported record does not hide the other
imported accounts. These addresses are shown separately from the original
accounts. The renderer cannot submit import approvals or private keys.

```quint
pure def nativeImportAllowed(c: Custody, approved: bool, family: str, confirmed: str, derived: str): bool =
  approved and walletServes(c) and (family == "evm" or family == "solana") and reviewedSenderMatches(confirmed, derived)

type ImportedKeySlot = MissingImportedKey | ReadableImportedKey | UnreadableImportedKey
type ImportedKeyAdmission = SealImportedKey | KeepImportedKey | RefuseImportedKey
type ImportedAccountSlot = { account: str, availability: ImportedKeySlot }

pure def importedKeyAdmission(slot: ImportedKeySlot): ImportedKeyAdmission = match slot {
  | MissingImportedKey => SealImportedKey
  | ReadableImportedKey => KeepImportedKey
  | UnreadableImportedKey => RefuseImportedKey
}
pure def importedKeyListed(slot: ImportedKeySlot): bool = slot == ReadableImportedKey
pure def listedImportedAccounts(slots: List[ImportedAccountSlot]): List[ImportedAccountSlot] =
  slots.select(slot => importedKeyListed(slot.availability))

pure def lawOnlyMissingImportedKeysAreWritten(slot: ImportedKeySlot): bool =
  (importedKeyAdmission(slot) == SealImportedKey iff slot == MissingImportedKey) and
    (importedKeyAdmission(slot) == KeepImportedKey iff slot == ReadableImportedKey)
pure def lawUnreadableImportedKeysDoNotHideOtherAccounts(slots: List[ImportedAccountSlot], address: str): bool =
  listedImportedAccounts(List({ account: address, availability: UnreadableImportedKey }).concat(slots)) == listedImportedAccounts(slots)
pure val slotsValues = Set(List(), List({ account: "0xA1", availability: ReadableImportedKey },
  { account: "So1", availability: ReadableImportedKey }, { account: "So2", availability: UnreadableImportedKey }))
```

### A native import preview is short-lived, exact and consumed once

The native host may open one import preview at a time. A fresh approval for
the exact entered key lets the resident wallet derive the public address.
Preview creates no sealed record. It reports the origin request's key
digest and public address. An open preview can be used for 30 seconds.
A fresh native commit or cancellation must name the same preview identifier,
family, address and digest before the deadline. Either consumes the preview.
Only an admitted commit may write the key. The resident discards expired
previews.

```quint
type ImportIdentity = { previewId: str, family: str, address: str, keyDigest: str }
type LiveImportPreview = { identity: ImportIdentity, expiresAt: int }
type ImportPreview = NoImportPreview | OpenImportPreview(LiveImportPreview)
type ImportDecision = CommitImport | CancelImport
type ImportPreviewUse = PreviewRefused | PreviewUsed({ remaining: ImportPreview, decision: ImportDecision })
pure val nativeImportPreviewLifetime = 30000
pure def sameImportIdentity(a: ImportIdentity, b: ImportIdentity): bool =
  a.previewId == b.previewId and a.family == b.family and a.address == b.address and a.keyDigest == b.keyDigest
pure def mayOpenNativeImportPreview(preview: ImportPreview, now: int): bool = match preview {
  | NoImportPreview => true
  | OpenImportPreview(live) => live.expiresAt <= now
}
pure def nativeImportPreviewExpiresAt(now: int): int = now + nativeImportPreviewLifetime
pure def openNativeImportPreview(preview: ImportPreview, identity: ImportIdentity, now: int): ImportPreview =
  if (mayOpenNativeImportPreview(preview, now)) OpenImportPreview({ identity: identity, expiresAt: nativeImportPreviewExpiresAt(now) })
  else preview
pure def useNativeImportPreview(preview: ImportPreview, asked: ImportIdentity, decision: ImportDecision, now: int): ImportPreviewUse =
  match preview {
    | NoImportPreview => PreviewRefused
    | OpenImportPreview(live) =>
      if (now < live.expiresAt and sameImportIdentity(live.identity, asked))
        PreviewUsed({ remaining: NoImportPreview, decision: decision })
      else PreviewRefused
  }
pure def lawAnOpenNativeImportPreviewCannotBeReplaced(preview: ImportPreview, asked: ImportIdentity, now: int): bool = match preview {
  | NoImportPreview => true
  | OpenImportPreview(live) => now < live.expiresAt implies openNativeImportPreview(preview, asked, now) == preview
}
pure def lawOnlyAnExactLiveNativeImportPreviewCanBeUsed(preview: ImportPreview, asked: ImportIdentity, decision: ImportDecision, now: int): bool =
  match preview {
    | NoImportPreview => useNativeImportPreview(preview, asked, decision, now) == PreviewRefused
    | OpenImportPreview(live) =>
      (now >= live.expiresAt or not(sameImportIdentity(live.identity, asked))) implies
        useNativeImportPreview(preview, asked, decision, now) == PreviewRefused
  }
pure def lawTheOwnerChoosesWhetherANativeImportWrites(preview: ImportPreview, asked: ImportIdentity, decision: ImportDecision, now: int): bool =
  match preview {
    | NoImportPreview => true
    | OpenImportPreview(live) =>
      (now < live.expiresAt and sameImportIdentity(live.identity, asked)) implies
        useNativeImportPreview(preview, asked, decision, now) == PreviewUsed({ remaining: NoImportPreview, decision: decision })
  }
pure def lawANativeImportPreviewIsConsumedOnce(preview: ImportPreview, asked: ImportIdentity, decision: ImportDecision, later: ImportDecision, now: int): bool = {
  val result = useNativeImportPreview(preview, asked, decision, now)
  match result {
    | PreviewRefused => true
    | PreviewUsed(used) => useNativeImportPreview(used.remaining, asked, later, now) == PreviewRefused
  }
}
pure val importExample = { previewId: "first", family: "evm", address: "0xA1", keyDigest: "key" }
pure val previewValues = Set(NoImportPreview, OpenImportPreview({ identity: importExample, expiresAt: nativeImportPreviewLifetime }))
pure val askedValues = Set(importExample, { ...importExample, previewId: "another" }, { ...importExample, family: "solana" },
  { ...importExample, address: "0xB2" }, { ...importExample, keyDigest: "other" })
pure val identityValues = Set(importExample)
pure val recordedValues = identityValues
pure val nowValues = Set(0, nativeImportPreviewLifetime - 1, nativeImportPreviewLifetime)
```

### A native owner can recover an exact durable import result

When Save's reply is lost, a fresh native proof lets the serving wallet
return the public outcome it durably recorded for that exact preview,
family, confirmed address and key digest. The new sealed key carries the
evidence when a key was added. An already-held key stays unchanged and
gets a separate completion record. With no matching durable evidence the
outcome stays unknown. Recovery reads the result after a preview expires
or a resident restart, and never writes a key or returns private material.

```quint
type ImportReceipt = NoImportReceipt | AddedImportReceipt({ identity: ImportIdentity }) | HeldImportReceipt({ identity: ImportIdentity })
type ImportOutcome = ImportAdded | ImportAlreadyHeld | ImportUnknown
pure val receiptValues = Set(NoImportReceipt, AddedImportReceipt({ identity: importExample }), HeldImportReceipt({ identity: importExample }))
pure def recordedImportOutcome(asked: ImportIdentity, receipt: ImportReceipt): ImportOutcome = match receipt {
  | NoImportReceipt => ImportUnknown
  | AddedImportReceipt(recorded) => if (sameImportIdentity(recorded.identity, asked)) ImportAdded else ImportUnknown
  | HeldImportReceipt(recorded) => if (sameImportIdentity(recorded.identity, asked)) ImportAlreadyHeld else ImportUnknown
}
pure def recoverNativeImport(c: Custody, approved: bool, asked: ImportIdentity, receipt: ImportReceipt): ImportOutcome =
  if (approved and walletServes(c)) recordedImportOutcome(asked, receipt) else ImportUnknown
pure def lawOnlyAnExactNativeImportReceiptCanBeRecovered(c: Custody, approved: bool, recorded: ImportIdentity, asked: ImportIdentity): bool =
  not(sameImportIdentity(recorded, asked)) implies
    (recoverNativeImport(c, approved, asked, AddedImportReceipt({ identity: recorded })) == ImportUnknown and
     recoverNativeImport(c, approved, asked, HeldImportReceipt({ identity: recorded })) == ImportUnknown)
pure def lawNativeImportRecoveryReportsRecordedOutcome(c: Custody, identity: ImportIdentity): bool =
  walletServes(c) implies
    (recoverNativeImport(c, true, identity, AddedImportReceipt({ identity: identity })) == ImportAdded and
     recoverNativeImport(c, true, identity, HeldImportReceipt({ identity: identity })) == ImportAlreadyHeld and
     recoverNativeImport(c, true, identity, NoImportReceipt) == ImportUnknown)
```
