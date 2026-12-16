lemma DriveRequestedScopeFilter(asked: seq<DriveCapability>, s: DriveScope)
  ensures (s in driveRequestedScopes(asked)) ==
    (s in ProofLib.Filter((s: DriveScope) => (exists k :: k in asked && (s in driveScopesFor(k))), allDriveScopes))
{}

lemma DriveRequestedScopeMembership(asked: seq<DriveCapability>, s: DriveScope)
  ensures s in driveRequestedScopes(asked) <==> (s in allDriveScopes &&
    (exists k :: k in asked && s in driveScopesFor(k)))
{
  DriveRequestedScopeFilter(asked, s);
  ProofLib.FilterMember((s: DriveScope) => (exists k :: k in asked && (s in driveScopesFor(k))), allDriveScopes, s);
}

lemma DriveCapabilityMembership(scopes: seq<DriveScope>, k: DriveCapability)
  ensures k in driveCapabilitiesOf(scopes) <==> driveGrantsCapability(scopes, k)
{
  assert k in allDriveCapabilities;
  assert driveCapabilitiesOf(scopes) == ProofLib.Filter((k: DriveCapability) => driveGrantsCapability(scopes, k), allDriveCapabilities);
  ProofLib.FilterMember((k: DriveCapability) => driveGrantsCapability(scopes, k), allDriveCapabilities, k);
}

lemma DriveRequestedScopeGrants(asked: seq<DriveCapability>, k: DriveCapability)
  requires k in asked
  ensures driveGrantsCapability(driveRequestedScopes(asked), k)
{
  var s := driveScopesFor(k)[0];
  assert s in allDriveScopes && s in driveScopesFor(k);
  DriveRequestedScopeMembership(asked, s);
  assert s in driveRequestedScopes(asked);
}

lemma lawEveryAskedDriveCapabilityIsGrantedByItsScopes_ensures(asked: seq<DriveCapability>)
  ensures (lawEveryAskedDriveCapabilityIsGrantedByItsScopes(asked) == true)
{
  forall k | k in asked ensures k in driveCapabilitiesOf(driveRequestedScopes(asked)) {
    DriveRequestedScopeGrants(asked, k);
    DriveCapabilityMembership(driveRequestedScopes(asked), k);
  }
}
