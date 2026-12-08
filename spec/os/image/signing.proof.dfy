lemma lawAdmittedPlanMapsEveryRequiredKey_ensures(required: seq<string>, mapped: seq<string>)
  ensures (lawAdmittedPlanMapsEveryRequiredKey(required, mapped) == true)
{
  ProofLib.FilterNone((set_x: string) => !((set_x in mapped)), required);
}

lemma lawAdmittedDescriptorPinsAReleaseLock_ensures(r: ReleaseDescriptor)
  ensures (lawAdmittedDescriptorPinsAReleaseLock(r) == true)
{
  reveal Std.Collections.Seq.Filter();
}

lemma lawAdmittedChannelTrustsOnlyTheProductsKeys_ensures(ch: ReleaseChannel, product: os__image__product_ProductDescriptor, r: ReleaseDescriptor)
  ensures (lawAdmittedChannelTrustsOnlyTheProductsKeys(ch, product, r) == true)
{
  reveal Std.Collections.Seq.Filter();
}

lemma lawOnlyInstalledStallionHistoryAdmitsTheTwoChildChain_ensures(installed: bool)
  ensures (lawOnlyInstalledStallionHistoryAdmitsTheTwoChildChain(installed) == true)
{
  assert "boot" in stallionBootPartitions;
  assert "boot" !in chainedBootPartitions;
  assert !bootChainAdmitted("stallion", avbAlgorithm, chainedBootPartitions);
  assert bootChainAdmitted("historical", avbAlgorithm, chainedBootPartitions);
  assert recordedChainAdmitted("stallion", avbAlgorithm, chainedBootPartitions, installed) == installed;
}

lemma lawAChangedPolicyAssignmentStopsTheUpdatePackage_ensures(macFiles: seq<MacPermissions>, macPolicy: MacPermissions)
  ensures (lawAChangedPolicyAssignmentStopsTheUpdatePackage(macFiles, macPolicy) == true)
{
  assert macPolicy in macFiles + [macPolicy];
}

lemma lawATestCertificateInMacPermissionsStopsTheUpdatePackage_ensures(macFiles: seq<MacPermissions>, macSigner: MacSigner)
  ensures (lawATestCertificateInMacPermissionsStopsTheUpdatePackage(macFiles, macSigner) == true)
{
  var file := MacPermissions([macSigner], [platformDirective()], [platformDirective()]);
  assert file in macFiles + [file];
  assert macSigner in file.signers;
}
