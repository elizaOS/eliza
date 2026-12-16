// A named capability is in the vocabulary, and the filter keeps what passes.
lemma lawEveryNamedCapabilityIsNegotiated_ensures(names: seq<string>, c: Capability)
  ensures (lawEveryNamedCapabilityIsNegotiated(names, c) == true)
{
  if !isRefused(negotiate(true, names)) && capabilityName(c) in names {
    lawTheVocabularyListsEveryCapability_ensures(c);
    var p := (x: Capability) => (capabilityName(x) in names);
    ProofLib.FilterMember(p, allCapabilities, c);
    assert c in namedCapabilities(names);
  }
}

// A declared capability is in the vocabulary, and the filter keeps what passes.
lemma lawADeclaredCapabilityIsNegotiated_ensures(names: seq<string>, c: Capability)
  ensures (lawADeclaredCapabilityIsNegotiated(names, c) == true)
{
  if capabilityName(c) in names {
    lawTheVocabularyListsEveryCapability_ensures(c);
    var p := (x: Capability) => (capabilityName(x) in names);
    ProofLib.FilterMember(p, allCapabilities, c);
    assert c in namedCapabilities(names);
  }
}

lemma CapabilityVocabularyUnion()
  ensures allCapabilities == recordCapabilities + ProofLib.Filter((set_x: Capability) => !((set_x in recordCapabilities)), otherCapabilities)
{
}

lemma lawTheVocabularyListsEveryCapability_ensures(c: Capability)
  ensures (lawTheVocabularyListsEveryCapability(c) == true)
{
  match c {
    case CalendarLocalEventV1 => assert recordCapabilities[0] == c;
    case CalendarCreateV1 => assert recordCapabilities[1] == c;
    case CalendarNextReadV1 => assert recordCapabilities[2] == c;
    case CalendarAgendaReadV1 => assert recordCapabilities[3] == c;
    case CalendarAvailabilityReadV1 => assert recordCapabilities[4] == c;
    case CalendarNamedReadV1 => assert recordCapabilities[5] == c;
    case NamedTargetV1 => assert recordCapabilities[6] == c;
    case NotesLocalRecordV1 => assert recordCapabilities[7] == c;
    case NotesQueryV1 => assert recordCapabilities[8] == c;
    case NotesSearchV1 => assert recordCapabilities[9] == c;
    case NotesListFilterV1 => assert recordCapabilities[10] == c;
    case NotesOrganizeV1 => assert recordCapabilities[11] == c;
    case RemindersLocalRecordV1 => assert recordCapabilities[12] == c;
    case RemindersLocalRecordV2 => assert recordCapabilities[13] == c;
    case RemindersCreateV1 => assert recordCapabilities[14] == c;
    case PhotosLibraryV1 => assert recordCapabilities[15] == c;
    case PhotosViewV1 => assert recordCapabilities[16] == c;
    case CameraCapturePhotoV1 => assert recordCapabilities[17] == c;
    case FilesBrowserV1 => assert otherCapabilities[0] == c;
    case MapsSelectedReadV1 => assert otherCapabilities[1] == c;
    case ClockHandoffV1 => assert otherCapabilities[2] == c;
    case ClockHandoffV2 => assert otherCapabilities[3] == c;
    case SmsSendV1 => assert otherCapabilities[4] == c;
    case MmsSendV1 => assert otherCapabilities[5] == c;
    case SmsComposeV1 => assert otherCapabilities[6] == c;
    case MessagesReadV1 => assert otherCapabilities[7] == c;
    case PhoneDialV1 => assert otherCapabilities[8] == c;
    case PhoneCallV1 => assert otherCapabilities[9] == c;
    case ContactsWriteV1 => assert otherCapabilities[10] == c;
    case VoicemailReadV1 => assert otherCapabilities[11] == c;
    case VoicemailDeleteV1 => assert otherCapabilities[12] == c;
    case SmsLatestSenderV1 => assert otherCapabilities[13] == c;
    case SmsLatestSenderV2 => assert otherCapabilities[14] == c;
    case NotesRecordV1 => assert otherCapabilities[15] == c;
    case PhotosViewSelectedV1 => assert otherCapabilities[16] == c;
    case PhotosViewNewestV1 => assert otherCapabilities[17] == c;
    case CameraLibraryIdV1 => assert otherCapabilities[18] == c;
    case CameraCaptureLensV1 => assert otherCapabilities[19] == c;
    case SmsComposeV2 => assert otherCapabilities[20] == c;
    case ContactsWriteV2 => assert otherCapabilities[21] == c;
    case ContactsShowV1 => assert otherCapabilities[22] == c;
    case ContactsReadV1 => assert otherCapabilities[23] == c;
    case ContactsLookupV1 => assert otherCapabilities[24] == c;
    case PhoneKeypadV1 => assert otherCapabilities[25] == c;
    case BrowserSearchV1 => assert otherCapabilities[26] == c;
    case BrowserTabsV1 => assert otherCapabilities[27] == c;
    case BrowserTabsCloseAllV1 => assert otherCapabilities[28] == c;
    case BrowserTabsShowV1 => assert otherCapabilities[29] == c;
    case BrowserFindV1 => assert otherCapabilities[30] == c;
    case BrowserHistoryV1 => assert otherCapabilities[31] == c;
    case BrowserOpenNewTabV1 => assert otherCapabilities[32] == c;
    case BrowserOpenDirectV1 => assert otherCapabilities[33] == c;
    case FilesShownTargetV1 => assert otherCapabilities[34] == c;
    case TelephonyViewsV1 => assert otherCapabilities[35] == c;
    case ContactsDraftV1 => assert otherCapabilities[36] == c;
    case CalendarDraftV1 => assert otherCapabilities[37] == c;
    case CalendarDayReadV1 => assert otherCapabilities[38] == c;
    case CalendarEditDraftV1 => assert otherCapabilities[39] == c;
    case MessagesRecentReadV1 => assert otherCapabilities[40] == c;
    case CallsRecentReadV1 => assert otherCapabilities[41] == c;
    case ScreenControlV1 => assert otherCapabilities[42] == c;
    case SystemControlsV1 => assert otherCapabilities[43] == c;
  }
  CapabilityVocabularyUnion();
  if c !in recordCapabilities {
    var p := (set_x: Capability) => !((set_x in recordCapabilities));
    ProofLib.FilterMember(p, otherCapabilities, c);
    assert c in ProofLib.Filter(p, otherCapabilities);
  }
}

lemma lawAControlUpgradeNeedsConfirmationAndIdle_ensures(confirmed: bool, idle: bool)
  ensures (lawAControlUpgradeNeedsConfirmationAndIdle(confirmed, idle) == true)
{
  reveal Std.Collections.Seq.Filter();
  assert distinctNames([capabilityName(Capability.SystemControlsV1)]);
}

lemma lawTheOlderFormsRunUnderTheOlderCapability_ensures(n: Negotiation)
  ensures (lawTheOlderFormsRunUnderTheOlderCapability(n) == true)
{
  assert Capability.SmsComposeV1 in smsComposeNeed(false, false).required;
  assert Capability.ContactsWriteV1 in contactUpdateNeed(false).required;
  assert Capability.PhoneDialV1 in phoneDialNeed(false).required;
}

lemma NegotiatedAlternativeMeetsNeed(n: Negotiation, need: Need, c: Capability)
  requires negotiatedHas(n, c) && need.required == [] && c in need.oneOf
  ensures meets(n, need)
{
  assert n.Negotiated? && c in n.capabilities;
  assert namesSome(need.oneOf);
  assert exists choice :: choice in need.oneOf && choice in n.capabilities;
}

lemma lawEitherSenderVersionNamesTheSuffix_ensures(n: Negotiation)
  ensures (lawEitherSenderVersionNamesTheSuffix(n) == true)
{
  if negotiatedHas(n, Capability.SmsLatestSenderV1) {
    NegotiatedAlternativeMeetsNeed(n, smsLatestSenderNeed(false), Capability.SmsLatestSenderV1);
  } else if negotiatedHas(n, Capability.SmsLatestSenderV2) {
    NegotiatedAlternativeMeetsNeed(n, smsLatestSenderNeed(false), Capability.SmsLatestSenderV2);
  }
}

lemma lawEitherClockVersionRunsAnOrdinaryHandoff_ensures(n: Negotiation)
  ensures (lawEitherClockVersionRunsAnOrdinaryHandoff(n) == true)
{
  if negotiatedHas(n, Capability.ClockHandoffV1) {
    NegotiatedAlternativeMeetsNeed(n, clockHandoffNeed(false), Capability.ClockHandoffV1);
  } else if negotiatedHas(n, Capability.ClockHandoffV2) {
    NegotiatedAlternativeMeetsNeed(n, clockHandoffNeed(false), Capability.ClockHandoffV2);
  }
}

lemma lawEveryOtherViewIsOffered_ensures(n: Negotiation, view: DeviceView)
  ensures (lawEveryOtherViewIsOffered(n, view) == true)
{
  if !telephonyView(view) && !negotiatedHas(n, Capability.TelephonyViewsV1) {
    match view {
      case HomeView => assert allViews[0] == view;
      case NotesView => assert allViews[1] == view;
      case RemindersView => assert allViews[2] == view;
      case BrowserView => assert allViews[3] == view;
      case CalendarView => assert allViews[4] == view;
      case FilesView => assert allViews[5] == view;
      case PhotosView => assert allViews[6] == view;
      case CameraView => assert allViews[7] == view;
      case MapsView => assert allViews[8] == view;
      case InboxView => assert allViews[9] == view;
      case SettingsView => assert allViews[10] == view;
      case WorkflowsView => assert allViews[11] == view;
      case PhoneView => assert allViews[12] == view;
      case MessagesView => assert allViews[13] == view;
      case ContactsView => assert allViews[14] == view;
    }
    var p := (v: DeviceView) => !(telephonyView(v));
    ProofLib.FilterMember(p, allViews, view);
  }
}
