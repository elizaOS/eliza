// spec/nativePhotoGraph/index.md, "Scanning requires granted photo access and skips assets already indexed"; spec/nativePhotoGraph/index.md, "Monitored geofence regions never exceed the platform limit of 20"
lemma IndexAssetFilterWithLib(s: PhotoGraphIndex, access: PhotoAccess, assetId: string)
  ensures indexAsset(s, access, assetId).indexedAssets ==
    s.indexedAssets + ProofLib.Filter((set_x: string) => !((set_x in s.indexedAssets)), [assetId])
{
}

lemma ArmGeofenceFilterWithLib(s: PhotoGraphIndex, regionId: string)
  ensures armGeofence(s, regionId).monitoredRegions ==
    s.monitoredRegions + ProofLib.Filter((set_x: string) => !((set_x in s.monitoredRegions)), [regionId])
{
}

lemma DisarmGeofenceFilterWithLib(s: PhotoGraphIndex, regionId: string)
  ensures disarmGeofence(s, regionId).monitoredRegions ==
    ProofLib.Filter((set_x: string) => !((set_x in [regionId])), s.monitoredRegions)
{
}

lemma indexAsset_ensures(s: PhotoGraphIndex, access: PhotoAccess, assetId: string)
  ensures (inv(s) ==> canIndexAsset(s, access, assetId) ==> alwaysIndexedAssetsNonEmptyIds(indexAsset(s, access, assetId)))
  ensures (inv(s) ==> canIndexAsset(s, access, assetId) ==> alwaysScanCountMatchesIndexedAssets(indexAsset(s, access, assetId)))
  ensures (inv(s) ==> canIndexAsset(s, access, assetId) ==> alwaysGeofencesWithinAppleLimit(indexAsset(s, access, assetId)))
  ensures (inv(s) ==> canIndexAsset(s, access, assetId) ==> alwaysMonitoredRegionsNonEmptyIds(indexAsset(s, access, assetId)))
  ensures (inv(s) ==> canIndexAsset(s, access, assetId) ==> stepIndexedAssetsMonotonic(s, indexAsset(s, access, assetId)))
{
  if inv(s) && canIndexAsset(s, access, assetId) {
    IndexAssetFilterWithLib(s, access, assetId);
    var p := (set_x: string) => !((set_x in s.indexedAssets));
    ProofLib.FilterCons(p, [assetId]);
    ProofLib.FilterNil(p, [assetId][1..]);
    assert indexAsset(s, access, assetId).indexedAssets == s.indexedAssets + [assetId];
  }
}

lemma armGeofence_ensures(s: PhotoGraphIndex, regionId: string)
  ensures (inv(s) ==> canArmGeofence(s, regionId) ==> alwaysIndexedAssetsNonEmptyIds(armGeofence(s, regionId)))
  ensures (inv(s) ==> canArmGeofence(s, regionId) ==> alwaysScanCountMatchesIndexedAssets(armGeofence(s, regionId)))
  ensures (inv(s) ==> canArmGeofence(s, regionId) ==> alwaysGeofencesWithinAppleLimit(armGeofence(s, regionId)))
  ensures (inv(s) ==> canArmGeofence(s, regionId) ==> alwaysMonitoredRegionsNonEmptyIds(armGeofence(s, regionId)))
  ensures (inv(s) ==> canArmGeofence(s, regionId) ==> stepIndexedAssetsMonotonic(s, armGeofence(s, regionId)))
{
  if inv(s) && canArmGeofence(s, regionId) {
    ArmGeofenceFilterWithLib(s, regionId);
    var p := (set_x: string) => !((set_x in s.monitoredRegions));
    ProofLib.FilterCons(p, [regionId]);
    ProofLib.FilterNil(p, [regionId][1..]);
    assert armGeofence(s, regionId).monitoredRegions == s.monitoredRegions + [regionId];
  }
}

lemma disarmGeofence_ensures(s: PhotoGraphIndex, regionId: string)
  ensures (inv(s) ==> canDisarmGeofence(s, regionId) ==> alwaysIndexedAssetsNonEmptyIds(disarmGeofence(s, regionId)))
  ensures (inv(s) ==> canDisarmGeofence(s, regionId) ==> alwaysScanCountMatchesIndexedAssets(disarmGeofence(s, regionId)))
  ensures (inv(s) ==> canDisarmGeofence(s, regionId) ==> alwaysGeofencesWithinAppleLimit(disarmGeofence(s, regionId)))
  ensures (inv(s) ==> canDisarmGeofence(s, regionId) ==> alwaysMonitoredRegionsNonEmptyIds(disarmGeofence(s, regionId)))
  ensures (inv(s) ==> canDisarmGeofence(s, regionId) ==> stepIndexedAssetsMonotonic(s, disarmGeofence(s, regionId)))
{
  if inv(s) && canDisarmGeofence(s, regionId) {
    DisarmGeofenceFilterWithLib(s, regionId);
    var p := (set_x: string) => !((set_x in [regionId]));
    ProofLib.FilterMember(p, s.monitoredRegions, "");
  }
}
