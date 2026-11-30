lemma CatalogRegisterBridge(r: Registry, id: string, version: int, valid: bool)
  ensures register(r, id, version, valid).contributedIds == r.contributedIds + ProofLib.Filter((set_x: string) => !((set_x in r.contributedIds)), [id])
{}

lemma register_ensures(r: Registry, id: string, version: int, valid: bool)
  ensures (inv(r) ==> canRegister(r, valid) ==> alwaysContributedIdsMatchMap(register(r, id, version, valid)))
  ensures (inv(r) ==> canRegister(r, valid) ==> stepRegistrationDropsCache(r, "register", register(r, id, version, valid)))
{
  if inv(r) && canRegister(r, valid) {
    var after := register(r, id, version, valid);
    CatalogRegisterBridge(r, id, version, valid);
    forall key | key in after.contributedIds
      ensures ("$" + key) in after.contributed
    {
      if !(key in r.contributedIds) {
        ProofLib.FilterMember((set_x: string) => !((set_x in r.contributedIds)), [id], key);
        assert key == id;
      }
    }
  }
}
