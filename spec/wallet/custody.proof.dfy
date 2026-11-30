lemma WalletImportedAccountsFilter(slots: seq<ImportedAccountSlot>)
  ensures listedImportedAccounts(slots) == ProofLib.Filter((slot: ImportedAccountSlot) => importedKeyListed(slot.availability), slots)
{
}

lemma lawUnreadableImportedKeysDoNotHideOtherAccounts_ensures(slots: seq<ImportedAccountSlot>, address: string)
  ensures (lawUnreadableImportedKeysDoNotHideOtherAccounts(slots, address) == true)
{
  var damaged := ImportedAccountSlot(address, ImportedKeySlot.UnreadableImportedKey);
  var observed := [damaged] + slots;
  assert observed[0] == damaged;
  assert observed[1..] == slots;
  assert !importedKeyListed(damaged.availability);
  ProofLib.FilterCons((slot: ImportedAccountSlot) => importedKeyListed(slot.availability), observed);
  WalletImportedAccountsFilter(observed);
  WalletImportedAccountsFilter(slots);
}
