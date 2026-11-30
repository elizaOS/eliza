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
cannot make one. Once made, the original accounts never change.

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
in a native flow. The trusted wallet host must authorize the attempt. The
wallet derives the address and stores the key only if it matches. An EVM
key must be a valid 32-byte scalar. A Solana CLI keypair must have a valid
seed and the public key it derives. Reimporting the same address keeps its
existing sealed record. The original two accounts are never replaced and
remain the defaults for balances and transfers. Every imported key stays
sealed under its wallet, chain family and address. The signed-in owner can
find the imported public addresses in wallet status after restarting the
agent. They are shown separately from the original accounts. The renderer
cannot submit import approvals or private keys.

```quint
pure def nativeImportAllowed(c: Custody, approved: bool, family: str, confirmed: str, derived: str): bool =
  approved and walletServes(c) and (family == "evm" or family == "solana") and reviewedSenderMatches(confirmed, derived)
```

### A native import preview is short-lived, exact and consumed once

The native host may open one import preview at a time. A fresh approval for
the exact entered key lets the resident wallet derive the public address.
Preview creates no sealed record. It reports the origin request's key
digest and public address and holds the private key in memory for at most
30 seconds. A fresh native commit or cancellation must name the same
preview identifier, family, address and digest. Either consumes the preview,
and only a commit writes the key. Expired previews cannot write anything.

```quint
type ImportIdentity = { previewId: str, family: str, address: str, keyDigest: str }
pure val nativeImportPreviewLifetime = 30000
pure def nativeImportPreviewMatches(saved: ImportIdentity, asked: ImportIdentity, expiresAt: int, now: int): bool =
  now < expiresAt and saved.previewId == asked.previewId and saved.family == asked.family and saved.address == asked.address and saved.keyDigest == asked.keyDigest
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
pure def nativeImportRecoveryAllowed(c: Custody, approved: bool, exactDurableEvidence: bool): bool =
  approved and walletServes(c) and exactDurableEvidence
```
