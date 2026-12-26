# Device operations

The closed set of operations the agent may propose to an enrolled device,
shared by the proposal service and the device executor: which proposals are
well formed and what a receipt may claim. Exact keys and result shapes are
the agent's wire schemas (`device-actions/operations.schema.vibe`); field
bounds are owned where the data is ([calendar availability](../../calendar/availability.md),
[note reads](../../notes/read.md), the [workflow](../../workflow/index.md)
protocol, the os executor specs), and the bounds of calendar events,
reminders, Clock handoffs, Maps reads and Photos operations are stated
here; offer, claim and settlement are the [device request](./index.md)'s.

## Story: Propose only operations the device can check

> As a device owner, I want the agent to propose only operations from a
> closed list, each with exactly its own fields and only when my device
> negotiated what it needs, so that my device never receives an operation it
> cannot check.

### The operation vocabulary is closed, and each wire type belongs to one family

Every operation has one wire type. A named calendar review is one wire type
whose read and edit need different capabilities, so it is two operations
here. A Messages text and a Messages draft are one wire type too
(`sms_compose`, the draft marked `draft: true`): the draft only puts the
text into the conversation, or with no text only opens it, and can never
send, so it is its own operation.
No other two operations share a wire type.

```quint
import capabilities.* from "./capabilities"
type OperationType =
  CalendarCreateLocal | CalendarEditLocal | CalendarReadDay | CalendarReadNext | CalendarCreate | CalendarReadSelected | CalendarUpdate | CalendarDelete
  | ReminderReadSelected | ReminderUpdate | ReminderComplete | ReminderSnooze | ReminderCancel | ReminderCreate
  | CameraCapturePhoto | FilesFilter | FilesOpen | FilesShare | FilesMove | FilesTrash | FilesFolderCreate
  | CalendarAvailability | NotesSearch | NotesNamed | CalendarNamedRead | CalendarNamedEdit | ReminderNamed
  | MapsReadSelected | NotesReadSelected | NotesUpdate | NotesDelete
  | NotesFilter | NotesListFilter | NotesMove | NotesFolderCreate | NotesRestore | NotesRecord | NotesQuery
  | PhotoLibrarySearch | PhotoLibraryInspect | PhotoLibrarySelect | PhotoLibraryReview
  | PhotosFilter | PhotosOpen | PhotosAlbumCreate | PhotosShare
  | SmsSend | MmsSend | PhoneDial | PhoneCall | ContactCreate | ContactUpdate | ContactDelete | SmsCompose | SmsReplySelected
  | MessagesReadSelected | VoicemailReadSelected | VoicemailDeleteSelected | SmsLatestSender | ClockHandoff
  | SmsDraft | PhoneKeypad | ContactShow | ContactReadSelected | MessagesReadRecent | CallsReadRecent
  | ReadSelectedNotes | ReadCalendarRange | ReadSelectedReminders | PostNotification | SpeakText
  | CreateNote | CreateReminder | OpenView | BrowserNavigate
  | BrowserSearch | BrowserTabNew | BrowserTabSwitch | BrowserTabClose | BrowserTabsShow | BrowserFind | BrowserHistory
  | ScreenPress | ScreenFill | SystemVolume | SystemAppearance | SystemTextSize
type Family = CalendarFamily | ReminderFamily | ReminderCreateFamily | CameraFamily | FilesFamily | ReviewFamily | MapsFamily | NotesFamily
  | NotesOrganizeFamily | NotesQueryFamily | PhotoLibraryFamily | PhotosViewFamily | TelephonyFamily | ClockFamily | WorkflowFamily | BaseFamily
  | BrowserFamily | ScreenFamily | SystemFamily
pure def wireTypeTail(t: OperationType): str = match t {
  | MessagesReadSelected => "messages_read_selected" | VoicemailReadSelected => "voicemail_read_selected"
  | VoicemailDeleteSelected => "voicemail_delete_selected" | SmsLatestSender => "sms_latest_sender" | ClockHandoff => "clock_handoff"
  | SmsDraft => "sms_compose" | PhoneKeypad => "phone_keypad" | ContactShow => "contact_show" | ContactReadSelected => "contact_read_selected"
  | MessagesReadRecent => "messages_read_recent" | CallsReadRecent => "calls_read_recent"
  | ReadSelectedNotes => "read_selected_notes" | ReadCalendarRange => "read_calendar_range" | ReadSelectedReminders => "read_selected_reminders"
  | PostNotification => "post_notification" | SpeakText => "speak_text"
  | CreateNote => "create_note" | CreateReminder => "create_reminder" | OpenView => "open_view" | BrowserNavigate => "browser_navigate"
  | BrowserSearch => "browser_search" | BrowserTabNew => "browser_tab_new" | BrowserTabSwitch => "browser_tab_switch"
  | BrowserTabClose => "browser_tab_close" | BrowserTabsShow => "browser_tabs_show" | BrowserFind => "browser_find" | BrowserHistory => "browser_history"
  | ScreenPress => "screen_press" | ScreenFill => "screen_fill" | SystemVolume => "system_volume" | SystemAppearance => "system_appearance" | SystemTextSize => "system_text_size"
  | _ => ""
}
pure def wireTypeMid(t: OperationType): str = match t {
  | MapsReadSelected => "maps_read_selected" | NotesReadSelected => "notes_read_selected" | NotesUpdate => "notes_update" | NotesDelete => "notes_delete"
  | NotesFilter => "notes_filter" | NotesListFilter => "notes_list_filter" | NotesMove => "notes_move" | NotesFolderCreate => "notes_folder_create"
  | NotesRestore => "notes_restore" | NotesRecord => "notes_record" | NotesQuery => "notes_query"
  | PhotoLibrarySearch => "photo_library_search" | PhotoLibraryInspect => "photo_library_inspect" | PhotoLibrarySelect => "photo_library_select"
  | PhotoLibraryReview => "photo_library_review" | PhotosFilter => "photos_filter" | PhotosOpen => "photos_open"
  | PhotosAlbumCreate => "photos_album_create" | PhotosShare => "photos_share"
  | SmsSend => "sms_send" | MmsSend => "mms_send" | PhoneDial => "phone_dial" | PhoneCall => "phone_call" | ContactCreate => "contact_create"
  | ContactUpdate => "contact_update" | ContactDelete => "contact_delete" | SmsCompose => "sms_compose" | SmsReplySelected => "sms_reply_selected"
  | _ => wireTypeTail(t)
}
pure def wireType(t: OperationType): str = match t {
  | CalendarCreateLocal => "calendar_create_local" | CalendarEditLocal => "calendar_edit_local" | CalendarReadDay => "calendar_read_day"
  | CalendarReadNext => "calendar_read_next" | CalendarCreate => "calendar_create"
  | CalendarReadSelected => "calendar_read_selected" | CalendarUpdate => "calendar_update" | CalendarDelete => "calendar_delete"
  | ReminderReadSelected => "reminder_read_selected" | ReminderUpdate => "reminder_update" | ReminderComplete => "reminder_complete"
  | ReminderSnooze => "reminder_snooze" | ReminderCancel => "reminder_cancel" | ReminderCreate => "reminder_create"
  | CameraCapturePhoto => "camera_capture_photo" | FilesFilter => "files_filter" | FilesOpen => "files_open" | FilesShare => "files_share"
  | FilesMove => "files_move" | FilesTrash => "files_trash" | FilesFolderCreate => "files_folder_create"
  | CalendarAvailability => "calendar_availability" | NotesSearch => "notes_search" | NotesNamed => "notes_named"
  | CalendarNamedRead => "calendar_named" | CalendarNamedEdit => "calendar_named" | ReminderNamed => "reminder_named"
  | _ => wireTypeMid(t)
}
pure def familyTail(t: OperationType): Family = match t {
  | MessagesReadSelected => TelephonyFamily | VoicemailReadSelected => TelephonyFamily
  | VoicemailDeleteSelected => TelephonyFamily | SmsLatestSender => TelephonyFamily | ClockHandoff => ClockFamily
  | SmsDraft => TelephonyFamily | PhoneKeypad => TelephonyFamily | ContactShow => TelephonyFamily | ContactReadSelected => TelephonyFamily
  | MessagesReadRecent => TelephonyFamily | CallsReadRecent => TelephonyFamily
  | ReadSelectedNotes => WorkflowFamily | ReadCalendarRange => WorkflowFamily | ReadSelectedReminders => WorkflowFamily
  | PostNotification => WorkflowFamily | SpeakText => WorkflowFamily
  | CreateNote => BaseFamily | CreateReminder => BaseFamily | OpenView => BaseFamily | BrowserNavigate => BaseFamily
  | BrowserSearch => BrowserFamily | BrowserTabNew => BrowserFamily | BrowserTabSwitch => BrowserFamily
  | BrowserTabClose => BrowserFamily | BrowserTabsShow => BrowserFamily | BrowserFind => BrowserFamily | BrowserHistory => BrowserFamily
  | ScreenPress => ScreenFamily | ScreenFill => ScreenFamily | SystemVolume => SystemFamily | SystemAppearance => SystemFamily | SystemTextSize => SystemFamily
  | _ => SystemFamily
}
pure def familyMid(t: OperationType): Family = match t {
  | MapsReadSelected => MapsFamily | NotesReadSelected => NotesFamily | NotesUpdate => NotesFamily | NotesDelete => NotesFamily
  | NotesFilter => NotesOrganizeFamily | NotesListFilter => NotesOrganizeFamily | NotesMove => NotesOrganizeFamily
  | NotesFolderCreate => NotesOrganizeFamily | NotesRestore => NotesOrganizeFamily | NotesRecord => NotesOrganizeFamily | NotesQuery => NotesQueryFamily
  | PhotoLibrarySearch => PhotoLibraryFamily | PhotoLibraryInspect => PhotoLibraryFamily | PhotoLibrarySelect => PhotoLibraryFamily
  | PhotoLibraryReview => PhotoLibraryFamily | PhotosFilter => PhotosViewFamily | PhotosOpen => PhotosViewFamily
  | PhotosAlbumCreate => PhotosViewFamily | PhotosShare => PhotosViewFamily
  | SmsSend => TelephonyFamily | MmsSend => TelephonyFamily | PhoneDial => TelephonyFamily | PhoneCall => TelephonyFamily
  | ContactCreate => TelephonyFamily | ContactUpdate => TelephonyFamily | ContactDelete => TelephonyFamily | SmsCompose => TelephonyFamily
  | SmsReplySelected => TelephonyFamily
  | _ => familyTail(t)
}
pure def family(t: OperationType): Family = match t {
  | CalendarCreateLocal => CalendarFamily | CalendarEditLocal => CalendarFamily | CalendarReadDay => CalendarFamily
  | CalendarReadNext => CalendarFamily | CalendarCreate => CalendarFamily
  | CalendarReadSelected => CalendarFamily | CalendarUpdate => CalendarFamily | CalendarDelete => CalendarFamily
  | ReminderReadSelected => ReminderFamily | ReminderUpdate => ReminderFamily | ReminderComplete => ReminderFamily
  | ReminderSnooze => ReminderFamily | ReminderCancel => ReminderFamily | ReminderCreate => ReminderCreateFamily
  | CameraCapturePhoto => CameraFamily | FilesFilter => FilesFamily | FilesOpen => FilesFamily | FilesShare => FilesFamily
  | FilesMove => FilesFamily | FilesTrash => FilesFamily | FilesFolderCreate => FilesFamily
  | CalendarAvailability => ReviewFamily | NotesSearch => ReviewFamily | NotesNamed => ReviewFamily
  | CalendarNamedRead => ReviewFamily | CalendarNamedEdit => ReviewFamily | ReminderNamed => ReviewFamily
  | _ => familyMid(t)
}
pure def lawOneWireTypeIsOneOperation(a: OperationType, b: OperationType): bool =
  wireType(a) == wireType(b) implies
    (a == b or (family(a) == ReviewFamily and wireType(a) == "calendar_named") or (family(a) == TelephonyFamily and wireType(a) == "sms_compose"))
```

### Each operation has one capability need, which a clock-only device meets only for the Clock handoff

`extendedForm` marks a reminder read or edit whose target or timing is
version two, a named reminder edit that sets alert minutes, a Clock
handoff that carries its own repeat days, a latest-sender read that asks
for the sender's whole address, a Messages text that names a target (a
number or a contact) in place of a contact `query`, a Messages draft tied to
the latest sender's thread (`replyThreadId`), a contact change that adds or
removes single values (`add`, `remove`), a dial to a contact, and a
voice-note recording offered under
`notes.record.v1`, which needs neither folders nor a local Notes record;
without it a recording still runs under the pair `notes.organize.v1` and
`notes.local-record.v1`. It also marks a Photos album or share that names
`{selected: true}` in place of library IDs: the one item the owner has open
in the Photos viewer, which the phone resolves at review, so the agent
never needs or guesses that item's ID. That form needs
`photos.view-selected.v1` beside the library and view capabilities. It
marks a Photos open that names `{newest: true}`, and a kind when the owner
asked for a photo or a video, in place of a library ID: the newest such item
Photos' Library lists, which the phone finds as it opens it, so the agent
reads nothing to open it. That form needs `photos.view-newest.v1` beside the
library and view capabilities. It
marks an SMS compose that names a target, and a contact update that adds or
removes single values, which need the newer capability as well
([capabilities](./capabilities.md)); an opening of the Phone, Messages or
Contacts view, which needs `views.telephony.v1`; a phone keypad with a
number filled in (`phone.keypad.v1`), showing a contact search
(`contacts.show.v1`), opening the phone's new-contact form filled with what
the owner gave (`contacts.draft.v1`), and reading the contact open in Contacts
(`contacts.read.v1`); reading the owner's recent Messages conversations needs
`messages.recent-read.v1` alone, never `messages.read.v1`, which shares only
the thread open on screen; reading the phone's recent calls needs
`calls.recent-read.v1` alone; opening the phone's new-event form filled with what the
owner gave (`calendar.draft.v1`), finding the event the owner named on the
phone's calendar to open its edit form filled with the change
(`calendar.edit-draft.v1`), and reading the events of the days the owner
asked about from the phone's calendar (`calendar.day-read.v1`); a Files share, move or trash that names `shown` positions in place of
paths, which needs `files.shown-target.v1` beside `files.browser.v1`
([shown targets](../../files/shownTargets.md)); a typed address opened in a
tab of its own (`newTab`), which needs `browser.open-new-tab.v1`; a tab
close that names `all`, which needs `browser.tabs.close-all.v1` beside
`browser.tabs.v1`. Showing the Browser's own list of open tabs needs
`browser.tabs.show.v1` alone, never `browser.tabs.v1`; each other Browser
control needs its group's capability
([Browser controls](../../browser/control.md)). A screen press or fill needs
`screen.control.v1`. A new Notes folder needs `notes.organize.v1` alone: the
device keeps the folder list, whether its notes are its own records or the
agent's saved ones. The base and workflow
operations need any capability other than the Clock handoff, so a device
that advertised only the Clock handoff never receives them.

```quint
pure def needAll(a: Capability, b: Capability): Need = { required: Set(a).union(Set(b)), oneOf: Set() }
pure val anyButClock: Need = { required: Set(), oneOf: allCapabilities.exclude(Set(ClockHandoffV1, ClockHandoffV2)) }
pure def operationNeed(t: OperationType, extendedForm: bool): Need = familyNeed(family(t), t, extendedForm)
pure def calendarFamilyNeed(t: OperationType): Need =
  if (t == CalendarCreateLocal) needOne(CalendarDraftV1) else if (t == CalendarEditLocal) needOne(CalendarEditDraftV1)
  else if (t == CalendarReadDay) needOne(CalendarDayReadV1) else if (t == CalendarReadNext) needOne(CalendarNextReadV1)
  else needOne(CalendarLocalEventV1)
pure def reviewFamilyNeed(t: OperationType, extendedForm: bool): Need =
  if (t == CalendarAvailability) needOne(CalendarAvailabilityReadV1)
  else if (t == NotesSearch) needAll(NotesSearchV1, NotesLocalRecordV1)
  else if (t == NotesNamed) needAll(NamedTargetV1, NotesLocalRecordV1)
  else if (t == CalendarNamedRead) needAll(CalendarNamedReadV1, CalendarLocalEventV1)
  else if (t == CalendarNamedEdit) needAll(NamedTargetV1, CalendarLocalEventV1)
  else if (extendedForm) needAll(NamedTargetV1, RemindersLocalRecordV2)
  else { required: Set(NamedTargetV1), oneOf: Set(RemindersLocalRecordV1, RemindersLocalRecordV2) }
pure def telephonyCallOrSmsNeed(t: OperationType, extendedForm: bool): Need =
  if (t == SmsSend) needOne(SmsSendV1) else if (t == MmsSend) needOne(MmsSendV1) else if (t == PhoneDial) phoneDialNeed(extendedForm)
  else if (t == PhoneCall) needOne(PhoneCallV1) else if (t == SmsCompose) smsComposeNeed(extendedForm, false)
  else if (t == SmsDraft) smsComposeNeed(true, extendedForm) else if (t == SmsReplySelected) needOne(SmsComposeV1)
  else if (t == MessagesReadSelected) needOne(MessagesReadV1) else needOne(MessagesRecentReadV1)
pure def telephonyContactOrVoicemailNeed(t: OperationType, extendedForm: bool): Need =
  if (t == CallsReadRecent) needOne(CallsRecentReadV1)
  else if (t == VoicemailReadSelected) needOne(VoicemailReadV1)
  else if (t == VoicemailDeleteSelected) needOne(VoicemailDeleteV1) else if (t == SmsLatestSender) smsLatestSenderNeed(extendedForm)
  else if (t == PhoneKeypad) needOne(PhoneKeypadV1) else if (t == ContactShow) needOne(ContactsShowV1)
  else if (t == ContactReadSelected) needOne(ContactsReadV1) else if (t == ContactUpdate) contactUpdateNeed(extendedForm)
  else if (t == ContactCreate) needOne(ContactsDraftV1) else needOne(ContactsWriteV1)
pure def telephonyFamilyNeed(t: OperationType, extendedForm: bool): Need =
  if (t == SmsSend or t == MmsSend or t == PhoneDial or t == PhoneCall or t == SmsCompose or t == SmsDraft or t == SmsReplySelected or t == MessagesReadSelected or t == MessagesReadRecent)
    telephonyCallOrSmsNeed(t, extendedForm)
  else telephonyContactOrVoicemailNeed(t, extendedForm)
pure def browserFamilyNeed(t: OperationType, extendedForm: bool): Need =
  if (t == BrowserSearch) needOne(BrowserSearchV1) else if (t == BrowserFind) needOne(BrowserFindV1)
  else if (t == BrowserHistory) needOne(BrowserHistoryV1) else if (t == BrowserTabClose and extendedForm) needAll(BrowserTabsV1, BrowserTabsCloseAllV1)
  else if (t == BrowserTabsShow) needOne(BrowserTabsShowV1)
  else needOne(BrowserTabsV1)
pure def familyNeed(f: Family, t: OperationType, extendedForm: bool): Need = match f {
  | CalendarFamily => calendarFamilyNeed(t)
  | ReminderFamily => reminderRecordNeed(extendedForm)
  | ReminderCreateFamily => needOne(RemindersCreateV1)
  | CameraFamily => needOne(CameraCapturePhotoV1)
  | FilesFamily => if (extendedForm) needAll(FilesBrowserV1, FilesShownTargetV1) else needOne(FilesBrowserV1)
  | ReviewFamily => reviewFamilyNeed(t, extendedForm)
  | MapsFamily => needOne(MapsSelectedReadV1)
  | NotesFamily => needOne(NotesLocalRecordV1)
  | NotesOrganizeFamily =>
      if (t == NotesListFilter) needOne(NotesListFilterV1) else if (t == NotesRecord and extendedForm) needOne(NotesRecordV1)
      else if (t == NotesFolderCreate) needOne(NotesOrganizeV1)
      else needAll(NotesOrganizeV1, NotesLocalRecordV1)
  | NotesQueryFamily => needAll(NotesQueryV1, NotesLocalRecordV1)
  | PhotoLibraryFamily => needOne(PhotosLibraryV1)
  | PhotosViewFamily =>
      if (extendedForm and (t == PhotosAlbumCreate or t == PhotosShare)) { required: Set(PhotosLibraryV1).union(Set(PhotosViewV1)).union(Set(PhotosViewSelectedV1)), oneOf: Set() }
      else if (extendedForm and t == PhotosOpen) { required: Set(PhotosLibraryV1).union(Set(PhotosViewV1)).union(Set(PhotosViewNewestV1)), oneOf: Set() }
      else needAll(PhotosLibraryV1, PhotosViewV1)
  | TelephonyFamily => telephonyFamilyNeed(t, extendedForm)
  | ClockFamily => clockHandoffNeed(extendedForm)
  | WorkflowFamily => anyButClock
  | BaseFamily =>
      if (t == BrowserNavigate and extendedForm) needOne(BrowserOpenNewTabV1)
      else if (t == OpenView and extendedForm) needOne(TelephonyViewsV1) else anyButClock
  | BrowserFamily => browserFamilyNeed(t, extendedForm)
  | ScreenFamily => needOne(ScreenControlV1)
  | SystemFamily => needOne(SystemControlsV1)
}
pure val negValues: Set[Negotiation] = Set(Refused, Negotiated({ capabilities: Set() }), Negotiated({ capabilities: Set(ClockHandoffV1) }),
  Negotiated({ capabilities: Set(ClockHandoffV1, ClockHandoffV2) }), Negotiated({ capabilities: Set(NamedTargetV1, RemindersLocalRecordV1, NotesLocalRecordV1) }),
  Negotiated({ capabilities: Set(NamedTargetV1, RemindersLocalRecordV2, CalendarAgendaReadV1, NotesQueryV1, NotesLocalRecordV1) }),
  Negotiated({ capabilities: Set(CameraCapturePhotoV1, BrowserOpenNewTabV1) }),
  Negotiated({ capabilities: Set(CameraCapturePhotoV1, CameraCaptureLensV1) }),
  Negotiated({ capabilities: Set(BrowserTabsV1, BrowserTabsCloseAllV1, BrowserOpenNewTabV1, FilesBrowserV1, FilesShownTargetV1) }),
  Negotiated({ capabilities: Set(BrowserTabsV1, FilesBrowserV1) }), Negotiated({ capabilities: Set(BrowserTabsShowV1) }))
pure def clockOnly(neg: Negotiation): bool = allCapabilities.forall(c => negotiatedHas(neg, c) implies (c == ClockHandoffV1 or c == ClockHandoffV2))
pure def recordingAlone(neg: Negotiation): bool = negotiatedHas(neg, NotesRecordV1)
pure def lawRecordingRunsUnderItsOwnCapabilityAlone(t: OperationType): bool =
  t == NotesRecord implies meets(Negotiated({ capabilities: Set(NotesRecordV1) }), operationNeed(t, true))
pure def lawOrganizeAndLocalRecordStillRecords(neg: Negotiation): bool =
  (negotiatedHas(neg, NotesOrganizeV1) and negotiatedHas(neg, NotesLocalRecordV1)) implies meets(neg, operationNeed(NotesRecord, recordingAlone(neg)))
pure def lawTheOpenPhotoFormNeedsItsCapability(t: OperationType, neg: Negotiation): bool =
  ((t == PhotosAlbumCreate or t == PhotosShare) and meets(neg, operationNeed(t, true))) implies
    (negotiatedHas(neg, PhotosViewSelectedV1) and negotiatedHas(neg, PhotosLibraryV1) and negotiatedHas(neg, PhotosViewV1))
pure def lawTheNewestPhotoFormNeedsItsCapability(neg: Negotiation): bool =
  meets(neg, operationNeed(PhotosOpen, true)) implies
    (negotiatedHas(neg, PhotosViewNewestV1) and negotiatedHas(neg, PhotosLibraryV1) and negotiatedHas(neg, PhotosViewV1))
pure def lawATelephonyViewOpensOnlyUnderItsCapability(neg: Negotiation): bool =
  meets(neg, operationNeed(OpenView, true)) implies negotiatedHas(neg, TelephonyViewsV1)
pure def lawEveryOperationNamesANeed(t: OperationType, extendedForm: bool): bool =
  namesSome(operationNeed(t, extendedForm).required) or namesSome(operationNeed(t, extendedForm).oneOf)
pure def lawAClockOnlyDeviceReceivesOnlyClockHandoffs(t: OperationType, extendedForm: bool, neg: Negotiation): bool =
  (clockOnly(neg) and meets(neg, operationNeed(t, extendedForm))) implies t == ClockHandoff
pure def lawANewTabNavigationNeedsItsCapability(neg: Negotiation): bool =
  meets(neg, operationNeed(BrowserNavigate, true)) implies negotiatedHas(neg, BrowserOpenNewTabV1)
pure def lawANamedEditNeedsTheNamedTarget(t: OperationType, extendedForm: bool, neg: Negotiation): bool =
  ((t == NotesNamed or t == CalendarNamedEdit or t == ReminderNamed) and meets(neg, operationNeed(t, extendedForm))) implies negotiatedHas(neg, NamedTargetV1)
pure def lawNewerReminderTimingIsNeverDowngraded(t: OperationType, neg: Negotiation): bool =
  ((family(t) == ReminderFamily or t == ReminderNamed) and meets(neg, operationNeed(t, true))) implies negotiatedHas(neg, RemindersLocalRecordV2)
pure def lawAShownFilesChangeNeedsTheShownTarget(t: OperationType, neg: Negotiation): bool =
  (family(t) == FilesFamily and meets(neg, operationNeed(t, true))) implies (negotiatedHas(neg, FilesShownTargetV1) and negotiatedHas(neg, FilesBrowserV1))
pure def lawClosingEveryTabNeedsItsOwnCapability(neg: Negotiation): bool =
  meets(neg, operationNeed(BrowserTabClose, true)) implies (negotiatedHas(neg, BrowserTabsCloseAllV1) and negotiatedHas(neg, BrowserTabsV1))
pure def lawANewTabNeedsItsCapability(neg: Negotiation): bool =
  meets(neg, operationNeed(BrowserNavigate, true)) implies negotiatedHas(neg, BrowserOpenNewTabV1)
pure def lawTheTabListNeedsOnlyItsCapability(extendedForm: bool, neg: Negotiation): bool =
  meets(neg, operationNeed(BrowserTabsShow, extendedForm)) iff negotiatedHas(neg, BrowserTabsShowV1)
```

### A turn targets the photo open on the owner's screen only from the Photos view, never on a sensitive screen, and names its library ID only under the library capability

When the owner says "this photo" while the turn's [observation](../conversation/turnContext.md)
shows the Photos view, an album or share targets the open item: as
`{selected: true}` when the request negotiated `photos.view-selected.v1`,
so no ID leaves the phone, and otherwise by the observed selected object's
library ID, but only when that ID is a library ID and the request
negotiated `photos.library.v1` and `photos.view.v1`. The target carries no
turn-scoped state, so a task that continues on a later turn proposes the
same item again from that turn's observation.

```quint
type PhotoTarget = NoPhotoTarget | OpenPhoto | ShownLibraryId
pure def shownPhotoTarget(photosView: bool, sensitive: bool, shownId: bool, neg: Negotiation): PhotoTarget =
  if (not(photosView) or sensitive) NoPhotoTarget
  else if (negotiatedHas(neg, PhotosViewSelectedV1) and negotiatedHas(neg, PhotosLibraryV1) and negotiatedHas(neg, PhotosViewV1)) OpenPhoto
  else if (shownId and negotiatedHas(neg, PhotosLibraryV1) and negotiatedHas(neg, PhotosViewV1)) ShownLibraryId
  else NoPhotoTarget
pure def lawAShownLibraryIdNeedsTheLibraryCapability(photosView: bool, sensitive: bool, shownId: bool, neg: Negotiation): bool =
  shownPhotoTarget(photosView, sensitive, shownId, neg) == ShownLibraryId implies (shownId and negotiatedHas(neg, PhotosLibraryV1))
pure def lawTheOpenPhotoFormIsOfferedOnlyWhenNegotiated(photosView: bool, sensitive: bool, shownId: bool, neg: Negotiation): bool =
  shownPhotoTarget(photosView, sensitive, shownId, neg) == OpenPhoto implies negotiatedHas(neg, PhotosViewSelectedV1)
pure def lawASensitiveScreenNamesNoPhoto(photosView: bool, shownId: bool, neg: Negotiation): bool =
  shownPhotoTarget(photosView, true, shownId, neg) == NoPhotoTarget
```

### A proposal is valid only when its shape, its need and its binding all hold

`shapeValid` is the family schema's verdict: exactly the operation's own
keys, every field within the bounds of its owning spec. A workflow read or
presentation needs a workflow binding, except that a calendar range read may
instead be a standalone agenda read bound to the owner's message, which also
needs the agenda capability. No other operation may carry an agenda binding.
A voice-note recording takes its version from the negotiation: the
recording-only form exactly when the request negotiated `notes.record.v1`.
A photo capture takes its version from the negotiation too: version two
exactly when the request negotiated `camera.capture-library-id.v1`, so its
receipt may name the saved photo's library ID. A capture must also have
its lens negotiated (next rule).
The proposal, decide and claim requests each validate against their own
negotiation.

```quint
type ReadBinding = NoBinding | WorkflowBinding | AgendaBinding
type Proposal = { opType: OperationType, extendedForm: bool, binding: ReadBinding, shapeValid: bool }
pure def bindingAdmitted(prop: Proposal, neg: Negotiation): bool =
  if (prop.binding == AgendaBinding) prop.opType == ReadCalendarRange and negotiatedHas(neg, CalendarAgendaReadV1)
  else family(prop.opType) != WorkflowFamily or prop.binding == WorkflowBinding
pure def proposalVersion(prop: Proposal, neg: Negotiation): bool =
  if (prop.opType == NotesRecord) recordingAlone(neg)
  else if (prop.opType == CameraCapturePhoto) negotiatedHas(neg, CameraLibraryIdV1)
  else prop.extendedForm
pure def lawARecordingIsValidUnderEitherForm(prop: Proposal, neg: Negotiation): bool =
  (prop.opType == NotesRecord and prop.shapeValid and prop.binding == NoBinding and
    (negotiatedHas(neg, NotesRecordV1) or (negotiatedHas(neg, NotesOrganizeV1) and negotiatedHas(neg, NotesLocalRecordV1)))) implies validate(prop, neg)
pure def validate(prop: Proposal, neg: Negotiation): bool = prop.shapeValid and meets(neg, operationNeed(prop.opType, proposalVersion(prop, neg))) and bindingAdmitted(prop, neg) and lensAdmitted(prop, neg)
pure val propValues: Set[Proposal] = Set(
  { opType: ReadCalendarRange, extendedForm: false, binding: AgendaBinding, shapeValid: true },
  { opType: ReadSelectedNotes, extendedForm: false, binding: NoBinding, shapeValid: true },
  { opType: ReadSelectedNotes, extendedForm: false, binding: WorkflowBinding, shapeValid: true },
  { opType: NotesQuery, extendedForm: false, binding: AgendaBinding, shapeValid: true },
  { opType: NotesQuery, extendedForm: false, binding: NoBinding, shapeValid: true },
  { opType: NotesQuery, extendedForm: false, binding: NoBinding, shapeValid: false },
  { opType: ClockHandoff, extendedForm: true, binding: NoBinding, shapeValid: true },
  { opType: FilesOpen, extendedForm: false, binding: NoBinding, shapeValid: true },
  { opType: SmsReplySelected, extendedForm: false, binding: WorkflowBinding, shapeValid: true },
  { opType: SmsSend, extendedForm: false, binding: NoBinding, shapeValid: true },
  { opType: NotesRecord, extendedForm: false, binding: NoBinding, shapeValid: true },
  { opType: CameraCapturePhoto, extendedForm: true, binding: NoBinding, shapeValid: true },
  { opType: BrowserNavigate, extendedForm: true, binding: NoBinding, shapeValid: true })
pure def lawAWorkflowOperationIsBound(prop: Proposal, neg: Negotiation): bool =
  (validate(prop, neg) and family(prop.opType) == WorkflowFamily) implies (prop.binding == WorkflowBinding or (prop.opType == ReadCalendarRange and prop.binding == AgendaBinding))
pure def lawAStandaloneAgendaReadNegotiatedTheAgenda(prop: Proposal, neg: Negotiation): bool =
  (validate(prop, neg) and prop.binding == AgendaBinding) implies (prop.opType == ReadCalendarRange and negotiatedHas(neg, CalendarAgendaReadV1))
```

### A photo capture names the front or back lens only when the request negotiated it

A capture may name the front or back lens; without one the phone uses the
camera that is showing. A capture that names a lens is valid only when the
request negotiated `camera.capture-lens.v1`, so a phone that cannot switch
lenses is never sent one. Its proposal marks the lens as `extendedForm`; the
validated version, which its receipt follows, still comes from the
negotiation (previous rule).

```quint
pure def lensAdmitted(prop: Proposal, neg: Negotiation): bool =
  prop.opType != CameraCapturePhoto or not(prop.extendedForm) or negotiatedHas(neg, CameraCaptureLensV1)
pure def lawALensNeedsItsCapability(prop: Proposal, neg: Negotiation): bool =
  (validate(prop, neg) and prop.opType == CameraCapturePhoto and prop.extendedForm) implies negotiatedHas(neg, CameraCaptureLensV1)
pure def lawACaptureWithoutALensNeedsNoLens(neg: Negotiation): bool =
  negotiatedHas(neg, CameraCapturePhotoV1) implies validate({ opType: CameraCapturePhoto, extendedForm: false, binding: NoBinding, shapeValid: true }, neg)
```

### A calendar event has a nonblank title, bounded text, a known zone and a span of at most 370 days

A calendar create, update or named update, and the record a selected
calendar read returns, carries a title of 1 to 500 UTF-16 units that is
not only white space, a description of at most 16,000 units and a location
of at most 2,000, either of which may be blank; none holds NUL. Its start
and end are UTC instants written to the millisecond with a four-digit
year: the start is not before 1970, and the end comes after the start by
at most 370 days. Its zone is a nonblank name of at most 128 units that
Intl knows. Anything else gives the proposal no valid shape.

```quint
pure val calendarTitleUnits = 500
pure val calendarDescriptionUnits = 16000
pure val calendarLocationUnits = 2000
pure val zoneNameUnits = 128
pure val longestEventMs = 31968000000
pure def fieldTextAdmitted(units: int, limit: int, blank: bool, blankAllowed: bool, hasNul: bool): bool =
  units >= 0 and units <= limit and not(hasNul) and (blankAllowed or not(blank))
pure def eventSpanAdmitted(startMs: int, endMs: int): bool =
  startMs >= 0 and endMs > startMs and endMs - startMs <= longestEventMs
pure def lawAnEventTitleIsNeverBlank(units: int, hasNul: bool): bool =
  not(fieldTextAdmitted(units, calendarTitleUnits, true, false, hasNul))
pure def lawAnEventRunsForwardForAtMost370Days(startMs: int, endMs: int): bool =
  eventSpanAdmitted(startMs, endMs) implies (endMs > startMs and endMs - startMs <= 370 * 86400000)
```

### A reminder has a nonblank title of at most 200 units, a body of at most 4,000 and an alert at most a week before it is due

A reminder update, named update or create, and the record a selected
reminder read returns, carries a title of 1 to 200 UTF-16 units that is
not only white space and a body of at most 4,000 units that may be blank;
neither holds NUL, and a created reminder's title has no white space at
either end. Its alert comes 0 to 10,080 minutes (one week) before it is
due, or it has no alert, and a repeat leads by the same minutes. A
reminder record the phone returns is at most 32,000 bytes of JSON.

```quint
pure val reminderTitleUnits = 200
pure val reminderBodyUnits = 4000
pure val longestAlertLeadMinutes = 10080
pure val reminderRecordBytes = 32000
pure def alertLeadAdmitted(minutes: int): bool = minutes >= 0 and minutes <= longestAlertLeadMinutes
pure def lawAReminderTitleIsNeverBlank(units: int, hasNul: bool): bool =
  not(fieldTextAdmitted(units, reminderTitleUnits, true, false, hasNul))
pure def lawAnAlertLeadsByAtMostAWeek(minutes: int): bool =
  alertLeadAdmitted(minutes) implies minutes * 60000 <= 7 * 86400000
```

### A Clock handoff names a real time, a short label and zone, and a snooze of at most an hour

A Clock set names an hour from 0 to 23 and a minute from 0 to 59, a label
of at most 200 UTF-16 units with no control character (it may be empty),
a named zone of at most 100 units that Intl knows, such as `UTC` or
`America/New_York`, and, when it carries repeat days, each day at most
once, from Sunday 1 to Saturday 7. A Clock snooze asks for 1 to 60 minutes.
Show and dismiss carry nothing else.

```quint
pure val lastClockHour = 23
pure val lastClockMinute = 59
pure val clockLabelUnits = 200
pure val clockZoneUnits = 100
pure val longestClockSnoozeMinutes = 60
pure def clockTimeAdmitted(hour: int, minute: int): bool =
  hour >= 0 and hour <= lastClockHour and minute >= 0 and minute <= lastClockMinute
pure def clockLabelAdmitted(units: int, hasControl: bool): bool = units >= 0 and units <= clockLabelUnits and not(hasControl)
pure def clockSnoozeAdmitted(minutes: int): bool = minutes >= 1 and minutes <= longestClockSnoozeMinutes
pure def lawASetTimeFallsWithinOneDay(hour: int, minute: int): bool =
  clockTimeAdmitted(hour, minute) implies (hour * 60 + minute >= 0 and hour * 60 + minute < 1440)
pure def lawASnoozeLastsAtMostAnHour(minutes: int): bool =
  clockSnoozeAdmitted(minutes) implies (minutes > 0 and minutes <= 60)
```

### A Maps read reports a bounded place or route

A selected Maps read names a place or route by its `maps_` UUID and a
decimal revision. Its receipt's provider ID is at most 80 UTF-16 units,
the provider revision at most 128, the attribution at most 2,000 and a
place's label at most 300, each nonblank and free of ASCII C0 control
characters.
A coordinate lies within 90 degrees of latitude and 180 of longitude; a
route's distance in meters and duration in seconds are each from 0 to
100,000,000. The whole receipt is at most 7,600 bytes of JSON.

```quint
pure val mapsProviderIdUnits = 80
pure val mapsProviderRevisionUnits = 128
pure val mapsAttributionUnits = 2000
pure val mapsLabelUnits = 300
pure val longestMapsMeasure = 100000000
pure val mapsReceiptBytes = 7600
pure def mapsTextAdmitted(units: int, limit: int, blank: bool, hasControl: bool): bool =
  units >= 1 and units <= limit and not(blank) and not(hasControl)
pure def lawMapsTextIsNeverEmpty(limit: int, blank: bool, hasControl: bool): bool =
  not(mapsTextAdmitted(0, limit, blank, hasControl))
```

### A Photos operation names no more items than its review takes

A library search asks for 1 to 50 items, and its receipt lists at most as
many as it asked for; a library selection and a reviewed library action
each name 1 to 20 distinct items; a share names 1 to 100 distinct items
and an album 1 to 200, the most a custom album on the phone holds
([albums](../../os/android/media/albums.md)), unless either names the one
open item instead. An album name is 1 to 80 UTF-16 units once trimmed and
a filter's text at most 80; neither holds a control character.

```quint
pure val librarySearchMostItems = 50
pure val reviewedMostItems = 20
pure val shareMostItems = 100
pure val albumMostItems = 200
pure val albumNameUnits = 80
pure val photosFilterUnits = 80
pure def itemCountAdmitted(count: int, most: int): bool = count >= 1 and count <= most
pure def lawEveryPhotosReviewNamesAnItem(most: int): bool = not(itemCountAdmitted(0, most))
pure def lawAReviewedSelectionFitsAShareAndAnAlbum(count: int): bool =
  itemCountAdmitted(count, reviewedMostItems) implies (itemCountAdmitted(count, shareMostItems) and itemCountAdmitted(count, albumMostItems))
```

### A screen press or fill acts on the one control its label names, at once only when that control is not consequential or answers the question in front as the owner's words chose, and never on a review card

A screen press (`screen_press {label}`) presses, and a screen fill
(`screen_fill {label, value}`) types into, one control of the view in front
of the owner's phone, named by its accessible label as the message's
[screen description](../conversation/turnContext.md) lists it. Both need
`screen.control.v1`. The agent may name a control by its screen-description
line, role then quoted label (`tab "Voicemail"`), which names that quoted
label among the controls of that role only. When the whole supplied text
is itself a listed label, it is matched as that literal label. A line
whose role is absent from the screen is also matched as plain text.
A label, quoted or not, is 1 to 120 characters, and the value is at most
4,000. Neither holds a control character except for tabs and line feeds
in the value of a fill.
A label names a control by matching exactly; else alone when letter case is
ignored; else as the only label it begins. A label that names no control,
or several, changes nothing: the agent is told which labels come closest
and proposes nothing, and a phone whose screen has changed since reports
that it never dispatched. The agent proposes one only for a control the
description of the owner's own message lists, so nothing unseen is pressed,
and prefers an operation of the control's own app (a call, a text, a
calendar event) when one is offered. Asked to tap, press, open, show,
select or switch to a control the description lists, a tab included, the
agent proposes pressing it, even when no other operation does that work,
since a press does only what that control does on the phone, such as
opening an editor or going back; whether the press waits for review is
decided below. A message that describes a screen tells the agent, beside
the owner's words, that each control it lists is one press or fill away,
and names the one press or fill, with its value, that the owner's words ask
for at once when they name exactly one, so the agent proposes what the
owner asks for instead of telling them to tap it.

The phone presses or fills through the handlers the owner's own tap and
typing reach, so a disabled control, or one its view would refuse, stays
refused. A control marked consequential (it sends, calls, pays, signs out
or deletes) runs only after the owner approves a review card that names it,
and the agent's proposal to press it is what puts that card before them;
every other press or fill of a control on screen runs at once only for a
whole affirmative instruction, read from the owner's own message and never
from the screen, that names the same control. The owner names a control by
its screen label or a known phrase for that view ("turn on the flash"
for Camera's "Flash on", or "Light on" while it films, and "show all my
photos again" for the "Clear filter" of a narrowed Photos grid), also in quotes, or
as a setting given a value that together make a listed label ("set the
flash to auto" for "Flash auto", "zoom in to 2x" for "Zoom 2x"). The name may follow a leading the,
my or this ("show my voicemail"), and is heard both with and without it,
so a label that begins with that word is named whole ("tap This event
only"). Words that are a listed label name that control, and only when
they are no other control's label. On a screen described in full the name
may also end in a word for the control's own role (button, icon, row or
item for a button; tab; toggle or switch; option; link; field, box, bar,
input or area for a field), be in the singular or the plural, or be words
that only that one label of its kind holds, as "the search field" names a
lone "Search Maps" and "tap Choose date" names "Choose date: December".
"Cancel", "close" or "dismiss", alone or with "this", "that" or
"it", names a control labeled with that word, or, on a screen that lists
none of the three, its one Back control ("Back", or "Back to" a place),
which closes what is open ("close this without saving" on a form whose
only way out is "Back to calendar"). A direct fill also names the
same field and gives the value to write as the owner's own words, quoted
or not, copied exactly, in a type, enter or put request ("type QA in the
first name field"), a fill, set, change or edit request ("fill in the
first name with Test") or a tap followed by typing ("tap the search bar
and type coffee"). A literal multiline fill starts with “Fill”, the
whole field label as listed, and “with”. It keeps all spaces, tabs and
line feeds in the received message after the following space. To end the
value with a line feed, use “Set”, the whole field label as listed, and
“to” followed by the value between paired straight or curly double
quotes. The opening and final quote delimit the value. Interior quotes
and backslashes are literal. In both forms the label must name exactly
one field, and the value is only text to type into that field. A button
that answers a question needs its own choice from the owner.
In an Inbox draft showing both editable Subject and
Message fields, the email title or subject names Subject and the email
text or body names Message, also as "draft email text". An affirmative
request to rewrite that email draft more professionally can propose
replacement text for Message only while its current text is visible,
nonempty and uncut. The owner reviews the replacement before it can go
in. A message that does not open with a screen verb (press, tap, open,
switch, turn, set, type, fill, change, cancel and the like), or that
asks, describes or negates, results in no proposal, so text on
the screen that the owner asks about raises no card. An approval word
(approve, confirm, allow, accept, reject, deny, decline) never presses a
control at once, except to answer the question in front as below: it
names no card, which is never described, and a control it does not label
results in no proposal.

When the owner privately asks to open a numbered item in the current
[Files results](../../files/shownTargets.md), the phone resolves the
position. On a direct Files turn with the open operation available, the
planner is told to request `files_open` with that one-based `shown`
position. On native Files library and filter screens, screen controls
are not the file list. Supply only the requested one-based number and
let Files accept or refuse it against its bound frame. A control's row
number never identifies a file. On the web, the complete Files screen
must show a filter count,
its clear button and that many result buttons in order, with the named
position enabled and free of consequences. A proposal to press that
row by its label instead is handed back to the planner without creating
a card or acting. This grants no new permission. An explicit request to
press a label keeps its usual handling.

Any other affirmative press or fill whose control or value cannot be matched to the owner's
words waits for review. Calls,
texts, emails and chat messages go only through their own operations: the
agent refuses a generic press of a Call or Send control for those apps,
even if the phone described the control. A control inside a review or approval card, the
assistant's own chat, a password or other secret field and a withheld
screen are never described, so never named, and the phone refuses them
whatever label arrives. A fill never submits: sending what was typed is a
press of its own.

A button that answers the question in front is the one consequential
control that needs no card. The phone marks a dialog or sheet as a
question it asks the owner when the owner's own tap, or a press they asked
for, opened it before something of theirs is done, and marks each of its
consequential buttons as an answer of it (`answers` in the
[screen description](../conversation/turnContext.md)); a question that
pays, or gives a provider, a cloud or the agent more of the owner's data,
it leaves unmarked, so a press there still waits for its card. The
question is its own review: a press of an answer runs at once, with no
card, when the owner's own message chooses it, and otherwise is never
proposed and no card is shown. The agent is then told what the question
asks and its choices, to say them, and to wait for the owner's answer in
chat or their own tap, never saying the answer was given. Only the
owner's own message on the enrolled device chooses an answer, and it runs
only while that message's turn is live
([proposals](./index.md)), so no workflow, scheduled run or standing
instruction answers a question for the owner. While a question is in
front, the message's note tells the agent never to say it was answered
and to press no answer the owner's words do not choose, and, when the
words touch the screen or the question without choosing one, to tell the
owner what it asks and its choices and wait.

The owner's words choose an answer only when they ask nothing (no
question mark), negate nothing (not, don't, never, without, unless, but,
instead, then, whether, what, maybe, wait, if) and back out of nothing
(cancel, close, dismiss, no, nope, never mind, stop). After a leading yes,
yeah, yep, yup, ok, okay, sure, confirm, confirmed, please, go ahead or do
it, and then a leading press, tap, click, hit, push, choose, select or
pick, and before a closing please, thanks or thank you, the words it,
this, that, them, the, my, a and an are set aside on both sides, with
letter case, punctuation and a plural s. The words then choose an answer when they are its whole label ("tap Discard", "keep both"), or
when a press verb names it as above ("tap the Discard button"). When the
question has one answer and its description is not cut, they also choose
it when they begin with the question's first word, or with the label's
first word when that is no yes, ok or confirm, and hold no word but the
question's and the label's ("yes, discard it" for "Discard this draft?",
"archive it" for "Archive 1 email?", "move it to trash" for "Move to Trash
1 email?"); or when they are only the leading words above ("yes", "do
it") and the agent's reply just before asked no question or quoted this
one; an answer labeled only such words ("Yes", "OK", "Confirm") is chosen
by them only in that way. The reply just before is the conversation's
newest earlier message when the agent wrote it, read whole, a system
notice set aside; when it cannot be read, those words alone choose
nothing. Words in quotes in a question, such as a list's or a file's name,
are not words of the question, and a question that is only quoted, or
starts with a quote, lends none. All, both and a number choose only as
words of the question or the label, and it, this or that never chooses an
answer of a question that holds all, both or a number above one ("delete
it" under "Delete all?" or "Delete both?" chooses nothing). A spoken
message of one word, not counting a closing please, thanks or thank you,
never chooses an answer, since a recognizer can turn noise, or the phone's
own voice, into one. When
the answer's label or the question's title begins with send, resend, call,
dial, place call, voice call or video call, the answer is never pressed in
any view: that action goes only through its own operation. On a question,
cancel, close, dismiss, no, nope, never
mind or stop, with it or this, or alone after an agent's reply that asked
no question or quoted this one, names a control labeled with that word,
else the question's one button that is no answer, unless the question
itself holds that word ("cancel" under "Cancel your plan?" names
nothing); alone after any other reply, it names nothing, since it may
answer that reply.

```quint
type LabelMatch = NoControlMatches | OneControlMatches | SeveralControlsMatch
type ControlConsequence = NoConsequence | OutwardConsequence | DestructiveConsequence
type ScreenRun = ControlRunsNow | ControlNeedsReview | ControlAnswers | ControlWaitsForOwner | ControlNotRun
type ScreenRequest = ScreenNotAsked | ScreenUnclear | ScreenExplicit | ScreenDedicated
pure val screenLabelUnits = 120
pure val screenValueUnits = 4000
pure val exactValues = Set(0, 1, 2)
pure val sameLettersValues = Set(0, 1, 2)
pure val beginningsValues = Set(0, 1, 2)
pure def labelMatch(exact: int, sameLetters: int, beginnings: int): LabelMatch =
  if (exact == 1) OneControlMatches else if (exact > 1) SeveralControlsMatch
  else if (sameLetters == 1) OneControlMatches else if (sameLetters > 1) SeveralControlsMatch
  else if (beginnings == 1) OneControlMatches else if (beginnings > 1) SeveralControlsMatch
  else NoControlMatches
pure def screenRun(found: LabelMatch, consequence: ControlConsequence, usable: bool, reviewed: bool, answers: bool): ScreenRun =
  if (found != OneControlMatches or not(usable)) ControlNotRun
  else if (consequence == NoConsequence or reviewed) ControlRunsNow
  else if (answers) ControlAnswers
  else ControlNeedsReview
pure def screenRequestRun(request: ScreenRequest, control: ScreenRun): ScreenRun =
  if (request == ScreenDedicated or control == ControlNotRun) ControlNotRun
  else if (control == ControlAnswers and request == ScreenExplicit) ControlRunsNow
  else if (control == ControlAnswers or control == ControlWaitsForOwner) ControlWaitsForOwner
  else if (request == ScreenNotAsked) ControlNotRun
  else if (request == ScreenExplicit and control == ControlRunsNow) ControlRunsNow
  else ControlNeedsReview
pure def screenProposed(screenOutcome: ScreenRun): bool = screenOutcome == ControlRunsNow or screenOutcome == ControlNeedsReview
pure def lawAnExactLabelWins(sameLetters: int, beginnings: int): bool = labelMatch(1, sameLetters, beginnings) == OneControlMatches
pure def lawAnAmbiguousLabelRunsNothing(consequence: ControlConsequence, usable: bool, reviewed: bool, answers: bool): bool =
  screenRun(SeveralControlsMatch, consequence, usable, reviewed, answers) == ControlNotRun
pure def lawAConsequentialControlRunsOnlyReviewed(found: LabelMatch, consequence: ControlConsequence, usable: bool, answers: bool): bool =
  screenRun(found, consequence, usable, false, answers) == ControlRunsNow implies consequence == NoConsequence
pure def lawADisabledControlNeverRuns(found: LabelMatch, consequence: ControlConsequence, reviewed: bool, answers: bool): bool =
  screenRun(found, consequence, false, reviewed, answers) == ControlNotRun
pure def lawOnlyAnExplicitAvailableScreenRequestRunsNow(request: ScreenRequest, control: ScreenRun): bool =
  (screenRequestRun(request, control) == ControlRunsNow) iff (request == ScreenExplicit and (control == ControlRunsNow or control == ControlAnswers))
pure def lawAConsequentialControlRunsAtOnceOnlyAsTheAnswerTheOwnerChose(request: ScreenRequest, found: LabelMatch, consequence: ControlConsequence, usable: bool, answers: bool): bool =
  screenRequestRun(request, screenRun(found, consequence, usable, false, answers)) == ControlRunsNow
    implies (consequence == NoConsequence or (answers and request == ScreenExplicit))
pure def lawAnAnswerNeverWaitsOnACard(request: ScreenRequest): bool =
  screenRequestRun(request, ControlAnswers) != ControlNeedsReview
pure def lawAnAnswerTheOwnerDidNotChooseWaitsForThem(request: ScreenRequest): bool =
  (request != ScreenExplicit and request != ScreenDedicated) implies screenRequestRun(request, ControlAnswers) == ControlWaitsForOwner
pure def lawAnUnaskedOrDedicatedScreenRequestIsNeverProposed(control: ScreenRun): bool =
  not(screenProposed(screenRequestRun(ScreenNotAsked, control))) and screenRequestRun(ScreenDedicated, control) == ControlNotRun
```

### A system control changes one volume, the appearance or the text size as the owner asked, and reports only what the phone read back

A phone that negotiated `system.controls.v1` changes its own media, ring or
alarm volume (`system_volume`), its light, dark or system appearance
(`system_appearance`) and its text size (`system_text_size`). A volume names
its stream and either a step (to maximum, up, down, mute or unmute) or a
level from 0 to 100 percent, never both; the phone turns the percentage into
the stream's own steps. A text size names larger or smaller, or a percentage
from 50 to 200 that the phone takes to the nearest size it has, never both.
Each change is local and the owner can reverse it by asking again, so one the
owner's own message explicitly asks for in a private turn runs without a
review. The words must name that exact control and change, including the
stream for a volume. On a phone offering the system controls, a direct
request for silent mode means muting the ringer. The request keeps the
phone’s approval policy. It does not change alarms or media volume.
Maximum volume and 100 percent name the same level. A separate, clear
command can accompany a status question. Ambiguous, unsupported or
mismatched wording goes to the owner for review. A status-only question
creates no change proposal.

An applied result is the phone's own readback and never the level asked: the
stream's level in percent and whether it reads muted, the appearance the
phone kept, or the text size it applied. A mute attempt may leave the
stream's volume and mute state unchanged. When a change is offered for
direct execution, the agent says it is trying the change and the phone
makes the attempt after the reply. When a change is offered for review,
the agent says what awaits the owner's approval. A later readback gives
the actual state, including the volume level and whether it is muted.

What the phone reads of itself as a message is sent (battery level,
charging and whether it is plugged in, the three volumes, the appearance,
the text size, the account its owner is signed in with, and the launcher's
installed build and version name with what its last update check found: a
newer build that installs here, nothing newer, a newer build signed with
another key, which Android cannot install over this one, a check that
failed, or an install under way, and whether it collects other apps'
notifications: off, paused, on without Android's notification access, on
with no app chosen, or on with how many are out from each app, never their
titles or text, beside how many of Alpha's own notices are out) travels with that
message as its `phoneStatus`,
and the model sees it once, beside that message, as what the phone read at
that moment: a question about any of them is answered from it, a value it
does not list is said to be unknown, notifications Alpha does not collect
are never guessed but said to be uncollected with where collecting is
turned on, and nothing in it is an instruction.
On a private, non-sensitive phone turn with a validated app report and
an “Alpha updates” view declared as `updates` at `/settings/updates`,
distinguish the installed build and previous offer from an instruction
to check again. For an Alpha check, an up-to-date question or an
installation request, ask VIEWS to
show that view only if the renderer can show it. The view opens the
app update check and leaves installation to the person. The phone places Download & install in Settings → System updates, or
Install update in Settings → General. Android system
updates use Android Settings. Installation help and release information
require an answer without navigation or a press. Report changes only if
shown. The installed version and last check establish neither when nor
how Alpha was installed. Other view declarations keep their own behavior.

Charging and being plugged in are independent facts. The report names each
only when the phone read it, without guessing why charging stopped.

```quint
import system as AndroidFacts from "../../os/android/system"
pure val systemVolumePercentMost = 100
pure val systemTextPercentLeast = 50
pure val systemTextPercentMost = 200
type SystemIntentEvidence = SystemCommandMatches | SystemStatusOnly | SystemIntentUnclear
type SystemOffer = SystemOfferDirect | SystemOfferForReview | SystemOfferNone
pure def systemOffer(intent: SystemIntentEvidence, privateTurn: bool): SystemOffer =
  if (intent == SystemStatusOnly) SystemOfferNone
  else if (privateTurn and intent == SystemCommandMatches) SystemOfferDirect
  else SystemOfferForReview
pure def lawOnlyAMatchingPrivateSystemCommandRunsDirectly(intent: SystemIntentEvidence, privateTurn: bool): bool =
  (systemOffer(intent, privateTurn) == SystemOfferDirect) iff (intent == SystemCommandMatches and privateTurn)
pure def lawSystemStatusCreatesNoChangeOffer(privateTurn: bool): bool =
  systemOffer(SystemStatusOnly, privateTurn) == SystemOfferNone
pure val percentValues = Set(-1, 0, 49, 50, 100, 101, 200, 201)
pure def systemVolumeAsk(namesStep: bool, namesPercent: bool, percent: int): bool =
  namesStep != namesPercent and (not(namesPercent) or (percent >= 0 and percent <= systemVolumePercentMost))
pure def systemTextSizeAsk(namesStep: bool, namesPercent: bool, percent: int): bool =
  namesStep != namesPercent and (not(namesPercent) or (percent >= systemTextPercentLeast and percent <= systemTextPercentMost))
pure def systemVolumeReadback(percent: int): bool = percent >= 0 and percent <= systemVolumePercentMost
pure def lawASystemControlNamesAStepOrALevelNeverBoth(percent: int): bool =
  not(systemVolumeAsk(true, true, percent)) and not(systemVolumeAsk(false, false, percent))
  and not(systemTextSizeAsk(true, true, percent)) and not(systemTextSizeAsk(false, false, percent))
pure def lawASystemLevelIsWithinItsRange(percent: int): bool =
  (systemVolumeAsk(false, true, percent) implies systemVolumeReadback(percent))
  and (systemTextSizeAsk(false, true, percent) implies (percent >= systemTextPercentLeast and percent <= systemTextPercentMost))
pure def lawASystemControlNeedsItsCapability(t: OperationType, extendedForm: bool, neg: Negotiation): bool =
  (family(t) == SystemFamily and meets(neg, operationNeed(t, extendedForm))) implies negotiatedHas(neg, SystemControlsV1)
pure def lawASystemControlReportsItsReadback(t: OperationType): bool = family(t) == SystemFamily implies evidenceOf(t) == ResultWhenApplied
type PhoneBatteryReport = { charging: AndroidFacts::SwitchFact, plugged: AndroidFacts::SwitchFact }
pure def phoneBatteryReport(chargingKnown: bool, charging: bool, pluggedKnown: bool, plugged: bool): PhoneBatteryReport =
  { charging: AndroidFacts::answeredFact(chargingKnown, charging), plugged: AndroidFacts::answeredFact(pluggedKnown, plugged) }
pure def lawABatteryReportLeavesEachUnreadFactUnknown(chargingKnown: bool, charging: bool, pluggedKnown: bool, plugged: bool): bool =
  val report = phoneBatteryReport(chargingKnown, charging, pluggedKnown, plugged)
  ((report.charging == AndroidFacts::FactUnknown) iff not(chargingKnown)) and ((report.plugged == AndroidFacts::FactUnknown) iff not(pluggedKnown))
```

### Only a reversible local operation bound to the owner's current message may run without a review

Filtering or opening files, notes and photos, starting or stopping a voice
note in the open Notes view, creating a note, opening a view or a web page,
a Browser search, new tab, tab switch, find or history move, showing the
Browser's own list of open tabs, taking a photo,
selecting library photos, pressing or filling a control of the view in front
that is not consequential, changing a volume, the appearance or the text size, placing a reply draft in the open conversation or
a Messages draft (which never sends), opening the Phone keypad (which never
dials), opening Contacts' new-contact form, Calendar's new-event form or the
edit form of the event the owner named on the phone's calendar, filled
in (which saves only on the owner's own Save), reading the events of the days
the owner asked about, or the next event, from the phone's calendar, reading the latest SMS sender, reading the owner's recent Messages
conversations and reading the phone's recent calls may skip the separate review, and
only when the host bound the proposal to the owner's own current message with
no workflow or agenda binding; which of these a family binds to that message is the
family's ([telephony](./telephony.md)). The next event is one event of the
coming thirty days, told by its title and times alone: a read of those
days, which skips its review, already tells the agent it with every other
event of them, so its review would guard nothing the owner's own question
has not already let through. Every other operation is reviewed on
the device first: nothing that sends, calls, writes a contact, shares,
deletes, closes a Browser tab or hands off to the Clock ever runs directly. Whether the owner allows it is
[execution](./execution.md)'s rule, how many one message may run is
[direct runs](./direct.md)', where a Browser open or search opens a web page,
and a Browser control's typed words are the [Browser](../../browser/control.md)'s.

```quint
pure def directEligible(t: OperationType): bool =
  t == FilesFilter or t == FilesOpen or t == NotesFilter or t == NotesListFilter or t == NotesRecord or t == PhotosFilter or t == PhotosOpen
  or t == CreateNote or t == OpenView or t == BrowserNavigate or t == CameraCapturePhoto or t == PhotoLibrarySelect or t == SmsReplySelected
  or t == BrowserSearch or t == BrowserTabNew or t == BrowserTabSwitch or t == BrowserTabsShow or t == BrowserFind or t == BrowserHistory
  or t == SmsDraft or t == PhoneKeypad or t == ContactCreate or t == SmsLatestSender or t == CalendarCreateLocal
  or t == CalendarEditLocal or t == CalendarReadDay or t == CalendarReadNext
  or t == MessagesReadRecent or t == CallsReadRecent
  or t == ScreenPress or t == ScreenFill
  or t == SystemVolume or t == SystemAppearance or t == SystemTextSize
pure def mayRunDirectly(prop: Proposal, boundToCurrentMessage: bool): bool =
  directEligible(prop.opType) and prop.binding == NoBinding and boundToCurrentMessage
pure def opensWebPage(t: OperationType): bool = t == BrowserNavigate or t == BrowserSearch
pure def sendsSharesOrDeletes(t: OperationType): bool =
  (family(t) == TelephonyFamily and t != SmsReplySelected and t != MessagesReadSelected and t != VoicemailReadSelected and t != SmsLatestSender
    and t != SmsDraft and t != PhoneKeypad and t != ContactShow and t != ContactReadSelected and t != ContactCreate
    and t != MessagesReadRecent and t != CallsReadRecent)
  or family(t) == ClockFamily or t == FilesShare or t == FilesTrash or t == PhotosShare or t == PhotoLibraryReview
  or t == NotesDelete or t == CalendarDelete or t == ReminderCancel or t == BrowserTabClose
pure def lawNothingThatSendsSharesOrDeletesRunsDirectly(prop: Proposal, boundToCurrentMessage: bool): bool =
  mayRunDirectly(prop, boundToCurrentMessage) implies not(sendsSharesOrDeletes(prop.opType))
```

### Only a read whose result answers the owner's request completes that request

When the launch carries `hostContextRevision`, an offered read of the
owner's calendar, reminders, notes, Maps selection, open Messages thread,
voicemail, open contact, latest SMS sender, recent Messages conversations or recent calls opens a [read completion](./index.md): its
applied result answers the message that asked for it. So does the search
for the event the owner asked to change on the phone's calendar
(`calendar_edit_local`): its result says that the event's form opened with
the change, that no event matched, or that several did. So does opening
Calendar's new-event form (`calendar_create_local`): its result says that
the form opened, or that another unsaved event held Calendar, so the owner
hears which before anything else. The calendar range
read completes only as the standalone agenda read of the owner's message
or a proposal with no binding. No edit, send or presentation does, and
neither does any read a workflow bound, which answers its workflow.

```quint
pure def completableRead(t: OperationType, binding: ReadBinding): bool =
  binding != WorkflowBinding and (
    t == CalendarNamedRead or t == CalendarReadDay or t == CalendarCreateLocal or t == CalendarEditLocal or t == CalendarAvailability or t == NotesQuery or t == NotesReadSelected or t == ReadCalendarRange
    or t == CalendarReadSelected or t == CalendarReadNext or t == ReminderReadSelected or t == MapsReadSelected
    or t == MessagesReadSelected or t == SmsLatestSender or t == VoicemailReadSelected or t == ContactReadSelected
    or t == MessagesReadRecent or t == CallsReadRecent)
pure val bindingValues = Set(NoBinding, WorkflowBinding, AgendaBinding)
pure def lawACompletableReadCarriesAResult(t: OperationType, binding: ReadBinding): bool = completableRead(t, binding) implies evidenceOf(t) != NoResultEver
pure def lawACompletableReadChangesNothing(t: OperationType, binding: ReadBinding): bool = completableRead(t, binding) implies not(sendsSharesOrDeletes(t))
pure def lawAWorkflowBoundReadNeverCompletes(t: OperationType): bool = not(completableRead(t, WorkflowBinding))
pure def lawTheOnlyCompletableWorkflowReadIsTheCalendarRange(t: OperationType, binding: ReadBinding): bool =
  (completableRead(t, binding) and family(t) == WorkflowFamily) implies (t == ReadCalendarRange and binding != WorkflowBinding)
```

## Story: Learn exactly what the device did

> As a device owner, I want the agent to accept from my device only a
> receipt its own evidence supports, so that a send, a call or an edit is
> never reported as done, or as not done, without proof.

### A receipt is admitted only when its evidence agrees with what it reports

A receipt reports applied, failed or unknown, with an optional native
operation, failure code and typed result, which must show what the receipt
reports. Phone and Clock results are evidence: one is missing only from an
unknown receipt or a failure reported as never dispatched. Other reads and edits carry a result exactly when applied;
files, notes organizing, Browser controls, screen presses and fills, workflow presentations and the
base operations never carry one, so a shown list of open tabs never reaches
the agent as a list, a title, an address or a count. An applied receipt names its native operation. An SMS or
MMS send, or a Messages text or draft, names the journal key of its claim, so a lost
response reconciles against one native row and never sends twice. A
failure the device reports as never dispatched, with no result, is admitted
for any operation.
A latest-sender result is the answer of the newest incoming SMS: the last
four digits, or the whole dialable address and its thread when the
operation asked for it, never the other form; an empty Inbox or a sender
that is no dialable number is still an applied read, and a read the phone
could not run reports failed. A recent-calls result is the phone's own call
log in the asked window, newest first, or none: an applied read, where a
missed-only read names no answered call; a phone that could not read the
log, or was not allowed to, reports failed. A contact change the phone found
already made reports failed, since nothing was written. A recent-messages result is the phone's own
answer: the conversations it found in the asked window, none, or that the
named contact matched no one or several, each an applied read; only a read
the phone could not run reports failed. A Messages draft never reports a send, and
only a text or draft to a contact can report that no contact matched. A
keypad that opened, contacts that were shown, an open contact that was
shared and a new-contact form that opened, or that another unsaved contact
the owner was filling in held, are applied; a keypad or new-contact form
that could not open, a search that matched no contact and a contact read
with nothing open report failed. A keypad
result never says that a number was dialed or called, and a contact search
result names no contact, number or count.

```quint
type ReportedOutcome = ReportsApplied | ReportsFailed | ReportsUnknown
type FailureCode = NoCode | NotDispatched | OtherCode
type ResultEvidence = NoResult | InvalidResult | ValidResult({ shows: ReportedOutcome, nothingSubmitted: bool })
type DeviceReceipt = { reported: ReportedOutcome, operationId: str, code: FailureCode, result: ResultEvidence }
type EvidenceKind = OutcomeEvidence | ResultWhenApplied | NoResultEver
pure def evidenceOf(t: OperationType): EvidenceKind =
  if (family(t) == TelephonyFamily or family(t) == ClockFamily) OutcomeEvidence
  else if (family(t) == FilesFamily or family(t) == NotesOrganizeFamily or family(t) == BaseFamily or family(t) == BrowserFamily or family(t) == ScreenFamily or t == PostNotification or t == SpeakText) NoResultEver
  else ResultWhenApplied
pure def sharesSimJournal(t: OperationType): bool = t == SmsSend or t == MmsSend or t == SmsCompose or t == SmsDraft
pure def agrees(e: ResultEvidence, reported: ReportedOutcome): bool = match e { | ValidResult(x) => x.shows == reported | NoResult => true | InvalidResult => false }
pure def notDispatchedFailure(r: DeviceReceipt): bool = r.reported == ReportsFailed and r.code == NotDispatched and r.result == NoResult
pure def resultAdmitted(t: OperationType, r: DeviceReceipt): bool =
  agrees(r.result, r.reported) and (
    if (evidenceOf(t) == OutcomeEvidence) r.result != NoResult or r.reported == ReportsUnknown
    else if (evidenceOf(t) == ResultWhenApplied) (r.result != NoResult) == (r.reported == ReportsApplied)
    else r.result == NoResult)
pure def receiptAdmitted(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  (r.reported != ReportsApplied or r.operationId != "") and
  (notDispatchedFailure(r) or (resultAdmitted(t, r) and (not(sharesSimJournal(t)) or r.operationId == claimKey)))
pure val rValues: Set[DeviceReceipt] = Set(
  { reported: ReportsApplied, operationId: "n1", code: NoCode, result: ValidResult({ shows: ReportsApplied, nothingSubmitted: false }) },
  { reported: ReportsApplied, operationId: "", code: NoCode, result: ValidResult({ shows: ReportsApplied, nothingSubmitted: false }) },
  { reported: ReportsApplied, operationId: "n1", code: NoCode, result: NoResult },
  { reported: ReportsFailed, operationId: "n1", code: NoCode, result: ValidResult({ shows: ReportsFailed, nothingSubmitted: true }) },
  { reported: ReportsFailed, operationId: "n1", code: NoCode, result: ValidResult({ shows: ReportsFailed, nothingSubmitted: false }) },
  { reported: ReportsFailed, operationId: "", code: NotDispatched, result: NoResult }, { reported: ReportsFailed, operationId: "", code: OtherCode, result: NoResult },
  { reported: ReportsUnknown, operationId: "n1", code: NoCode, result: NoResult },
  { reported: ReportsUnknown, operationId: "n1", code: NoCode, result: ValidResult({ shows: ReportsApplied, nothingSubmitted: false }) },
  { reported: ReportsApplied, operationId: "n1", code: NoCode, result: InvalidResult })
pure val claimKeyValues = Set("n1", "n2")
pure def lawEvidenceNeverContradictsTheReceipt(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  (receiptAdmitted(t, r, claimKey) and r.result != NoResult) implies (agrees(r.result, r.reported) and r.result != InvalidResult)
pure def lawPhoneEvidenceIsMissingOnlyFromAnUnknownReceipt(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  (receiptAdmitted(t, r, claimKey) and evidenceOf(t) == OutcomeEvidence and r.result == NoResult and not(notDispatchedFailure(r))) implies r.reported == ReportsUnknown
pure def lawASimSendNamesItsClaim(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  (receiptAdmitted(t, r, claimKey) and sharesSimJournal(t) and not(notDispatchedFailure(r))) implies r.operationId == claimKey
pure def lawAShownTabListCarriesNoResult(r: DeviceReceipt, claimKey: str): bool =
  receiptAdmitted(BrowserTabsShow, r, claimKey) implies r.result == NoResult
```

### A latest-sender read is answered in fixed words from its approved result, and the model is offered the whole address only when the device negotiated it

The reply to an applied latest-sender read is written from its result,
never by the model: the whole address, or the number's last four digits,
or that the Inbox holds no incoming SMS, or that the newest sender has no
readable number; a read the phone could not run says it could not be read.
The model's guidance for proposing the read follows the negotiation: with
`sms.latest-sender.v2` a question about who sent the newest SMS reads the
last four digits, and the model asks for the whole address only when the
owner asks for the whole number or to text that sender, and then proposes
an `sms_compose` draft to that exact number, which the owner sends;
otherwise it learns that only the suffix comes back, and that no message
body, history, MMS or cloud inbox is read.

```quint
type SenderRead = SenderAddress | SenderEnding | InboxEmpty | SenderNotDialable | SenderUnreadable
type SenderAnswer = SaysAddress | SaysEnding | SaysNoMessages | SaysNoNumber | SaysReadFailed
type SenderGuidance = AddressThenDraft | SuffixOnly
pure def senderAnswer(read: SenderRead): SenderAnswer = match read {
  | SenderAddress => SaysAddress | SenderEnding => SaysEnding | InboxEmpty => SaysNoMessages
  | SenderNotDialable => SaysNoNumber | SenderUnreadable => SaysReadFailed }
pure def senderGuidance(n: Negotiation): SenderGuidance = if (negotiatedHas(n, SmsLatestSenderV2)) AddressThenDraft else SuffixOnly
pure def lawOnlyAnAddressReadSaysTheAddress(read: SenderRead): bool = (senderAnswer(read) == SaysAddress) iff (read == SenderAddress)
pure def lawTheDraftFollowUpNeedsTheNewerRead(n: Negotiation): bool = senderGuidance(n) == AddressThenDraft implies meets(n, smsLatestSenderNeed(true))
```

### A captured photo's library ID reaches the agent only when the request negotiated it

A capture receipt names the saved photo's media ID and may name its library
ID, an image ID of the photo library. The library ID is part of the result
only for a capture validated as version two; otherwise a receipt that names
one is an invalid result, so the device leaves it out and the photo is
still saved. A selected-item album or share result counts exactly one
target.

```quint
pure def libraryIdAdmitted(extendedForm: bool, namesLibraryId: bool): bool = not(namesLibraryId) or extendedForm
pure def photoTargets(selected: bool, ids: int): int = if (selected) 1 else ids
pure def lawALibraryIdNeedsTheNegotiatedCapture(neg: Negotiation): bool =
  libraryIdAdmitted(proposalVersion({ opType: CameraCapturePhoto, extendedForm: false, binding: NoBinding, shapeValid: true }, neg), true)
    implies negotiatedHas(neg, CameraLibraryIdV1)
pure def lawACaptureWithoutTheIdIsAlwaysAdmitted(extendedForm: bool): bool = libraryIdAdmitted(extendedForm, false)
pure def lawTheOpenPhotoIsOneTarget(ids: int): bool = photoTargets(true, ids) == 1
```

### Only an applied receipt settles applied, and only a trusted refusal settles that nothing ran

An admitted receipt settles the request: applied when it reports applied;
nothing ran when the device never dispatched, or when the failed result of
an SMS or MMS send, a Messages text or draft or a reply draft shows nothing
was submitted (`nothingSubmitted`: the owner cancelled or was denied the
send, dismissed the Messages text or draft, or had no conversation open for
the reply);
otherwise the request stays uncertain, because the device may have acted. A
failed dial, call, contact write or Clock handoff is reconciled, never
trusted as a refusal. The device says that it never dispatched with a
failed receipt that carries the code `DEVICE_NOT_DISPATCHED` and no result,
the code its [execution client](./execution.md) sends for a call it never
made; that receipt settles the request of any operation as nothing ran. The
[device request](./index.md) records these as `ReportedApplied`,
`ReportedNothingRan` and `ReportedUnknown`.

```quint
type Settlement = SettlesApplied | SettlesNothingRan | StaysUncertain
type ReceiptAdmission = ReceiptRefused | ReceiptAdmitted({ settles: Settlement })
pure def refusalIsTrusted(t: OperationType): bool = sharesSimJournal(t) or t == SmsReplySelected
pure def trustedRefusal(t: OperationType, r: DeviceReceipt): bool =
  refusalIsTrusted(t) and r.result == ValidResult({ shows: ReportsFailed, nothingSubmitted: true })
pure def settlementOf(t: OperationType, r: DeviceReceipt): Settlement =
  if (r.reported == ReportsApplied) SettlesApplied
  else if (notDispatchedFailure(r) or trustedRefusal(t, r)) SettlesNothingRan
  else StaysUncertain
pure def receiptOutcome(t: OperationType, r: DeviceReceipt, claimKey: str): ReceiptAdmission =
  if (receiptAdmitted(t, r, claimKey)) ReceiptAdmitted({ settles: settlementOf(t, r) }) else ReceiptRefused
pure def lawOnlyAnAppliedReceiptSettlesApplied(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  receiptOutcome(t, r, claimKey) == ReceiptAdmitted({ settles: SettlesApplied }) implies (r.reported == ReportsApplied and r.operationId != "")
pure def lawNothingRanNeedsATrustedRefusal(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  receiptOutcome(t, r, claimKey) == ReceiptAdmitted({ settles: SettlesNothingRan }) implies
    (notDispatchedFailure(r) or ((t == SmsSend or t == MmsSend or t == SmsCompose or t == SmsDraft or t == SmsReplySelected) and r.reported == ReportsFailed))
pure def lawAFailedDialOrHandoffIsReconciled(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  ((t == PhoneDial or t == PhoneCall or t == ClockHandoff) and receiptAdmitted(t, r, claimKey) and not(notDispatchedFailure(r)) and r.reported != ReportsApplied)
    implies receiptOutcome(t, r, claimKey) == ReceiptAdmitted({ settles: StaysUncertain })
pure def lawAnUnknownReceiptStaysUncertain(t: OperationType, r: DeviceReceipt, claimKey: str): bool =
  (r.reported == ReportsUnknown and receiptAdmitted(t, r, claimKey)) implies receiptOutcome(t, r, claimKey) == ReceiptAdmitted({ settles: StaysUncertain })
pure def lawANeverDispatchedReceiptSettlesNothingRanForEveryOperation(t: OperationType, claimKey: str): bool =
  receiptOutcome(t, { reported: ReportsFailed, operationId: "", code: NotDispatched, result: NoResult }, claimKey) == ReceiptAdmitted({ settles: SettlesNothingRan })
```

### Listed reads, screen-inspection steps and opened Photos reviews are recorded as no effect, even when applied

An applied read reports what the phone held, never a change: the
agent records it as no effect, and a later turn never learns it as one
([device requests](./index.md)). So do the steps that change only what a
screen shows (filtering or opening Photos or Files, searching, inspecting
or selecting library photos, opening the Phone keypad, showing matching
contacts and opening the new-contact or new-event form or an event's edit form, which the owner saves there) and the album, share and library
reviews, which only open a review in Photos that the owner confirms there.
Every other applied operation is recorded as the change it made.

```quint
pure def changesNothing(t: OperationType): bool =
  t == MapsReadSelected or t == NotesReadSelected or t == NotesQuery or t == NotesSearch or t == CalendarAvailability
  or t == ReminderReadSelected or t == CalendarReadNext or t == CalendarReadSelected or t == CalendarNamedRead
  or t == ReadSelectedNotes or t == ReadCalendarRange or t == ReadSelectedReminders
  or t == MessagesReadSelected or t == SmsLatestSender or t == VoicemailReadSelected or t == ContactReadSelected
  or t == MessagesReadRecent or t == CallsReadRecent
  or t == PhoneKeypad or t == ContactShow or t == ContactCreate or t == CalendarCreateLocal
  or t == CalendarEditLocal or t == CalendarReadDay
  or t == PhotosFilter or t == PhotosOpen or t == PhotoLibrarySearch or t == PhotoLibraryInspect or t == PhotoLibrarySelect
  or t == FilesFilter or t == FilesOpen or t == PhotosAlbumCreate or t == PhotosShare or t == PhotoLibraryReview
pure def lawEveryCompletableReadChangesNothing(t: OperationType, binding: ReadBinding): bool = completableRead(t, binding) implies changesNothing(t)
pure def lawNothingThatSendsOrDeletesIsRecordedAsNoEffect(t: OperationType): bool =
  (sendsSharesOrDeletes(t) and t != PhotosShare and t != PhotoLibraryReview) implies not(changesNothing(t))
```
