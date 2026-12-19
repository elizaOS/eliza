lemma DriveConsentCapabilitiesFilter(ask: DriveGrantAsk, held: seq<cloud__services__google__drive_DriveCapability>)
  ensures driveConsentCapabilities(ask, held) ==
    (driveAskedCapabilities(ask) + ProofLib.Filter((set_x: cloud__services__google__drive_DriveCapability) => !((set_x in driveAskedCapabilities(ask))), held))
{
}

lemma lawEveryDriveConsentIncludesReadAndKeepsHeld_ensures(ask: DriveGrantAsk, held: seq<cloud__services__google__drive_DriveCapability>)
  ensures (lawEveryDriveConsentIncludesReadAndKeepsHeld(ask, held) == true)
{
  DriveConsentCapabilitiesFilter(ask, held);
  assert CapDriveRead in driveAskedCapabilities(ask);
  forall x | x in held ensures x in driveConsentCapabilities(ask, held) {
    if !(x in driveAskedCapabilities(ask)) {
      ProofLib.FilterMember((set_x: cloud__services__google__drive_DriveCapability) => !((set_x in driveAskedCapabilities(ask))), held, x);
    }
  }
}
