package ai.eliza.plugins.calendar;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.ContentProviderOperation;
import java.util.ArrayList;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CalendarContract;
import com.getcapacitor.*;
import com.getcapacitor.annotation.*;
import java.util.TimeZone;

/** CalendarProvider owns accounts, events and recurrence. No synthetic agenda. */
public abstract class CalendarPlugin extends Plugin {
 private final CalendarConfiguration configuration;
 private final CalendarCreationStore creations;
 private final ai.eliza.plugins.calendar.write.CalendarOptionCreationStore optionCreations;
 protected CalendarPlugin(CalendarConfiguration configuration){this.configuration=java.util.Objects.requireNonNull(configuration);this.creations=new CalendarCreationStore(configuration);this.optionCreations=new ai.eliza.plugins.calendar.write.CalendarOptionCreationStore(configuration);}

 /** Opt-in host persistence after native review. The default engine keeps its existing behavior. */
 protected boolean deferReviewedDeletion(){return false;}
 /**
  * Persists one reviewed deletion. Once a host has written a native dispatch claim for it, a later
  * failure must return status {@code unknown} instead of throwing: the action journal refuses to
  * finish a claimed entry any other way, and its receipt settles it.
  */
 protected JSObject enqueueReviewedDeletion(org.json.JSONObject target,String operationId)throws Exception{throw new UnsupportedOperationException("Deletion journal unavailable");}
 private org.json.JSONObject deletionTarget(CalendarEventGuard.Snapshot snapshot)throws Exception{return new org.json.JSONObject().put("sourceId",Long.toString(snapshot.calendarId)).put("sourceRevision",snapshot.sourceRevision).put("eventId",Long.toString(snapshot.id)).put("revision",snapshot.revision).put("scope","single-local-event").put("fields",agentFields(snapshot));}
 /** Exact provider revision and source are checked again immediately before one atomic batch.
  * The host must durably claim dispatch and enforce owner/permission policy before calling.
  * No invitation or event is recreated, and an unknown outcome must never be replayed. */
 public static JSObject deleteReviewedExact(android.content.Context context,CalendarConfiguration configuration,org.json.JSONObject target){
  JSObject result=new JSObject();boolean dispatched=false;
  try{
   if(androidx.core.content.ContextCompat.checkSelfPermission(context,Manifest.permission.READ_CALENDAR)!=android.content.pm.PackageManager.PERMISSION_GRANTED||androidx.core.content.ContextCompat.checkSelfPermission(context,Manifest.permission.WRITE_CALENDAR)!=android.content.pm.PackageManager.PERMISSION_GRANTED){result.put("status","permission-required");return result;}
   if(!"single-local-event".equals(target.getString("scope")))throw new IllegalArgumentException();
   long id=Long.parseLong(target.getString("eventId")),source=Long.parseLong(target.getString("sourceId"));
   CalendarEventGuard.Snapshot current=CalendarEventGuard.read(context.getContentResolver(),id,source);
   if(current==null||!current.direct(configuration.accountName,configuration.localCalendarName)||!current.revision.equals(target.getString("revision"))||!current.sourceRevision.equals(target.getString("sourceRevision"))){result.put("status","conflict");return result;}
   ArrayList<ContentProviderOperation> operations=current.assertions();operations.add(ContentProviderOperation.newDelete(CalendarContract.Events.CONTENT_URI).withSelection(CalendarContract.Events._ID+"=?",new String[]{Long.toString(id)}).withExpectedCount(1).build());
   dispatched=true;context.getContentResolver().applyBatch(CalendarContract.AUTHORITY,operations);
   try(Cursor row=context.getContentResolver().query(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,id),new String[]{CalendarContract.Events.DELETED},null,null,null)){if(row==null||row.moveToFirst()&&row.getInt(0)==0)throw new IllegalStateException("Deletion readback unavailable");}
   result.put("status","deleted");result.put("id",Long.toString(id));result.put("calendarId",Long.toString(source));result.put("revision",current.revision);
  }catch(android.content.OperationApplicationException conflict){result.put("status","conflict");}catch(Exception failure){result.put("status",dispatched?"unknown":"conflict");}
  return result;
 }
 private static boolean isSpace(char c){return c<=' '||Character.isWhitespace(c)||Character.isSpaceChar(c);}
 private static boolean blank(String value){for(int i=0;i<value.length();i++)if(!isSpace(value.charAt(i)))return false;return true;}
 private static String trimSpaces(String value){int start=0,end=value.length();while(start<end&&isSpace(value.charAt(start)))start++;while(end>start&&isSpace(value.charAt(end-1)))end--;return value.substring(start,end);}
 private boolean allowed(){return getPermissionState("calendar")==PermissionState.GRANTED;}
 private JSObject statusValue(String status){JSObject v=new JSObject();v.put("status",status);return v;}
 private void status(PluginCall c,String status){c.resolve(statusValue(status));}
 @PluginMethod public void requestAccess(PluginCall c){if(allowed())status(c,"granted");else requestPermissionForAlias("calendar",c,"permissionResult");}
 @PermissionCallback private void permissionResult(PluginCall c){status(c,allowed()?"granted":"denied");}
 @PluginMethod public void list(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  Long begin=c.getLong("begin"),end=c.getLong("end");
  if(begin==null||end==null||begin<0||end<=begin||end>9007199254740991L||end-begin>370L*86400000){c.reject("A valid calendar range of at most 370 days is required");return;}
  try{
   ai.eliza.plugins.calendar.read.CalendarReadAccess reader=new ai.eliza.plugins.calendar.read.CalendarReadAccess(getContext().getContentResolver(),getContext().getPackageName(),configuration.creationUriPrefix);
   JSObject value=new JSObject();value.put("status","ready");value.put("calendars",reader.calendars());if(configuration.maximumReadEvents==0){value.put("events",reader.events(begin,end));value.put("truncated",false);}else{org.json.JSONObject window=reader.window(begin,end,configuration.maximumReadEvents);value.put("events",window.getJSONArray("events"));value.put("truncated",window.getBoolean("truncated"));}c.resolve(value);
  }catch(Exception e){c.reject("Calendar provider could not be read");}
 }
 private boolean workflowReadAllowed(){return androidx.core.content.ContextCompat.checkSelfPermission(getContext(),Manifest.permission.READ_CALENDAR)==android.content.pm.PackageManager.PERMISSION_GRANTED;}
 private boolean workflowForeground(){return getActivity()!=null&&!getActivity().isFinishing()&&!getActivity().isDestroyed()&&getActivity().hasWindowFocus();}
 private boolean workflowForeground(android.app.AlertDialog review){return review!=null&&review==deleteDialog&&review.isShowing()&&getActivity()!=null&&!getActivity().isFinishing()&&!getActivity().isDestroyed()&&getActivity().getLifecycle().getCurrentState().isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)&&(workflowForeground()||review.getWindow()!=null&&review.getWindow().getDecorView().hasWindowFocus());}
 @PluginMethod public void requestWorkflowReadAccess(PluginCall c){if(workflowReadAllowed())status(c,"granted");else requestPermissionForAlias("workflowCalendarRead",c,"workflowPermissionResult");}
 @PermissionCallback private void workflowPermissionResult(PluginCall c){status(c,workflowReadAllowed()?"granted":"denied");}
 @PluginMethod public void workflowCalendars(PluginCall c){
  if(!workflowReadAllowed()){status(c,"permission-required");return;}if(!workflowForeground()){c.reject("Open Workflows before reading calendar sources");return;}
  try{JSArray calendars=new JSArray();try(Cursor rows=getContext().getContentResolver().query(CalendarContract.Calendars.CONTENT_URI,new String[]{CalendarContract.Calendars._ID,CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,CalendarContract.Calendars.ACCOUNT_NAME},null,null,CalendarContract.Calendars._ID+" ASC")){if(rows==null)throw new IllegalStateException();while(rows.moveToNext()){if(calendars.length()>=256)throw new IllegalStateException();JSObject row=new JSObject();row.put("id",Long.toString(rows.getLong(0)));row.put("name",rows.getString(1)==null?"":rows.getString(1));org.json.JSONObject identity=ai.eliza.plugins.calendar.read.CalendarSourceIdentity.read(getContext().getContentResolver(),rows.getLong(0));row.put("account",identity.getString("account"));row.put("sourceRevision",identity.getString("sourceRevision"));calendars.put(row);}}
   if(!workflowForeground()||!workflowReadAllowed())throw new IllegalStateException();JSObject value=new JSObject();value.put("status","ready");value.put("calendars",calendars);c.resolve(value);
  }catch(Exception unavailable){c.reject("Selected calendar sources could not be read");}
 }
 @PluginMethod public void readWorkflowRange(PluginCall c){
  if(!workflowReadAllowed()){status(c,"permission-required");return;}if(!workflowForeground()){c.reject("Workflow calendar read requires the foreground phone");return;}
  try{
   org.json.JSONArray events=ai.eliza.plugins.calendar.read.SelectedCalendarReader.readWorkflowRange(getContext().getContentResolver(),c.getArray("calendarIds"),c.getString("start"),c.getString("end"),c.getInt("maximumEvents"),c.getString("timeZone"));
   if(!workflowReadAllowed()||!workflowForeground())throw new IllegalStateException();JSObject value=new JSObject();value.put("status","ready");value.put("events",events);c.resolve(value);
  }catch(Exception unavailable){c.reject("Calendar read was not completed within the approved scope. Nothing was uploaded.");}
 }
 @PluginMethod public void open(PluginCall c){
  try {
   long id=Long.parseLong(c.getString("id",""));
   if(id<=0)throw new IllegalArgumentException();
   android.content.Intent intent=new android.content.Intent(android.content.Intent.ACTION_VIEW,ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,id));
   Long begin=c.getLong("begin"),end=c.getLong("end");
   if(begin!=null)intent.putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME,begin);
   if(end!=null)intent.putExtra(CalendarContract.EXTRA_EVENT_END_TIME,end);
   getActivity().startActivity(intent);status(c,"opened");
  }catch(Exception e){c.reject("Android Calendar could not open this event");}
 }
 private android.app.AlertDialog deleteDialog;
 private volatile String activeAgentOperation;
 private final java.util.concurrent.atomic.AtomicBoolean deleting=new java.util.concurrent.atomic.AtomicBoolean();
 private boolean unlocked(){android.app.KeyguardManager keyguard=(android.app.KeyguardManager)getContext().getSystemService(android.content.Context.KEYGUARD_SERVICE);return keyguard!=null&&!keyguard.isDeviceLocked();}
 /** Capture an exact provider revision only after checking the row the user selected. */
 @PluginMethod public void inspect(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  try{CalendarEventGuard.Snapshot snapshot=CalendarEventGuard.read(getContext().getContentResolver(),Long.parseLong(c.getString("id","")),Long.parseLong(c.getString("calendarId","")));
   // External first: a recurring row never matches one occurrence's expected times.
   if(snapshot!=null&&!snapshot.direct(configuration.accountName,configuration.localCalendarName)){status(c,"external");return;}
   if(snapshot==null||!snapshot.visible(c.getObject("expected"))){status(c,"conflict");return;}
   JSObject value=new JSObject();value.put("status","ready");value.put("revision",snapshot.revision);value.put("sourceRevision",snapshot.sourceRevision);c.resolve(value);
  }catch(Exception unavailable){status(c,"unavailable");}
 }
 /** Always asks native confirmation; callers cannot pass a flag that bypasses review. */
 @PluginMethod public void remove(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  if(!deleting.compareAndSet(false,true)){status(c,"busy");return;}
  try{
   final CalendarEventGuard.Snapshot snapshot=CalendarEventGuard.read(getContext().getContentResolver(),Long.parseLong(c.getString("id","")),Long.parseLong(c.getString("calendarId","")));
   if(snapshot!=null&&!snapshot.direct(configuration.accountName,configuration.localCalendarName)){deleting.set(false);status(c,"external");return;}
   if(snapshot==null||!snapshot.visible(c.getObject("expected"))||!snapshot.revision.equals(c.getString("revision",""))){deleting.set(false);status(c,"conflict");return;}
   getActivity().runOnUiThread(()->{
    // Publish only after dismissal releases the shared gate. Keep provider outcome even on cancellation.
    final java.util.concurrent.atomic.AtomicBoolean delivered=new java.util.concurrent.atomic.AtomicBoolean();
    final android.app.AlertDialog[] ownedDialog={null};final boolean[] resolved={false};final JSObject[] outcome={null};
    try{
    if(!workflowForeground()||!allowed()||!unlocked()){deleting.set(false);status(c,"unavailable");return;}
    String title=snapshot.event.getAsString("title"),zone=snapshot.event.getAsString("eventTimezone");
    String message=(title==null?"Untitled event":title)+"\n"+calendarIdentity()+"\n"+eventTimeDescription(snapshot.event.getAsLong("dtstart"),snapshot.event.getAsLong("dtend"),zone)+"\n"+NO_ATTENDEES+(deferReviewedDeletion()?"\n\nDelete this one local event after 10 seconds? You can Undo during that time.":"\n\nDelete this one local event? This cannot be undone.");
    deleteDialog=new android.app.AlertDialog.Builder(getActivity()).setTitle("Delete calendar event?").setMessage(message).setNegativeButton("Cancel",(dialog,which)->{}).setPositiveButton("Delete event",(dialog,which)->{
     resolved[0]=true;
     if(!allowed()||!unlocked()){outcome[0]=statusValue("permission-required");return;}
     boolean dispatched=false;
     try{
      // A host that refuses by throwing has not claimed dispatch; a claimed failure resolves unknown.
      if(deferReviewedDeletion()){outcome[0]=enqueueReviewedDeletion(deletionTarget(snapshot),null);return;}
      ArrayList<ContentProviderOperation> operations=snapshot.assertions();operations.add(ContentProviderOperation.newDelete(CalendarContract.Events.CONTENT_URI).withSelection(CalendarContract.Events._ID+"=?",new String[]{Long.toString(snapshot.id)}).withExpectedCount(1).build());
      dispatched=true;getContext().getContentResolver().applyBatch(CalendarContract.AUTHORITY,operations);
      try(Cursor row=getContext().getContentResolver().query(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,snapshot.id),new String[]{CalendarContract.Events.DELETED},null,null,null)){if(row==null||row.moveToFirst()&&row.getInt(0)==0)throw new IllegalStateException("Deletion readback unavailable");}
      JSObject value=new JSObject();value.put("status","deleted");value.put("id",Long.toString(snapshot.id));value.put("calendarId",Long.toString(snapshot.calendarId));value.put("revision",snapshot.revision);outcome[0]=value;
     }catch(android.content.OperationApplicationException conflict){outcome[0]=statusValue("conflict");}catch(Exception uncertain){outcome[0]=statusValue(dispatched?"unknown":"conflict");}
    }).create();
    ownedDialog[0]=deleteDialog;deleteDialog.setOnDismissListener(dialog->{if(deleteDialog==ownedDialog[0]){deleteDialog=null;deleting.set(false);}if(delivered.compareAndSet(false,true))c.resolve(outcome[0]!=null?outcome[0]:statusValue(resolved[0]?"unknown":"cancelled"));});deleteDialog.show();
    }catch(Exception unavailable){if(deleteDialog==ownedDialog[0]){deleteDialog=null;deleting.set(false);}if(delivered.compareAndSet(false,true))c.resolve(outcome[0]!=null?outcome[0]:statusValue("unavailable"));}
   });
  }catch(Exception unavailable){deleting.set(false);status(c,"unavailable");}
 }
 /** Scope evidence for the row the owner selected, read while they review it. The bridge plans the scope; nothing is written. */
 @PluginMethod public void inspectDeletion(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  try{
   String scope=c.getString("scope");JSObject expected=c.getObject("expected");
   if(scope!=null&&!scope.matches("event|occurrence|series")||expected==null)throw new IllegalArgumentException();
   CalendarEventGuard.ScopedDeletion snapshot=CalendarEventGuard.ScopedDeletion.of(getContext().getContentResolver(),Long.parseLong(c.getString("id","")),Long.parseLong(c.getString("calendarId","")));
   if(snapshot==null||!snapshot.matches(expected)){status(c,"conflict");return;}
   JSObject value=statusValue("ready");value.put("recurrence",snapshot.recurrence());value.put("writable",snapshot.writable());value.put("revision",snapshot.revision);value.put("sourceRevision",snapshot.sourceRevision);
   value.put("evidence",snapshot.evidence(getContext().getContentResolver(),expected.getLong("begin"),expected.getLong("end")));c.resolve(value);
  }catch(IllegalArgumentException|org.json.JSONException invalid){status(c,"conflict");}catch(Exception unavailable){status(c,"unavailable");}
 }
 /** Writes one staged deletion at once, after the bridge's Undo window: only while the reviewed revision holds, in one batch that asserts the family, and never replayed. */
 @PluginMethod public synchronized void dispatchDeletion(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  boolean dispatched=false;
  try{
   String change=c.getString("change","");long start=whole(c,"originalStart");
   ContentResolver resolver=getContext().getContentResolver();
   CalendarEventGuard.ScopedDeletion current=CalendarEventGuard.ScopedDeletion.of(resolver,Long.parseLong(c.getString("id","")),Long.parseLong(c.getString("calendarId","")));
   ArrayList<ContentProviderOperation> operations=current==null||!current.revision.equals(c.getString("revision",""))||!current.sourceRevision.equals(c.getString("sourceRevision",""))?null:current.batch(change,start);
   if(operations==null){status(c,"conflict");return;}
   dispatched=true;resolver.applyBatch(CalendarContract.AUTHORITY,operations);
   JSObject value=statusValue("committed");value.put("readback",current.readback(resolver,change,start));c.resolve(value);
  }catch(android.content.OperationApplicationException conflict){status(c,"conflict");}catch(Exception failure){status(c,dispatched?"unknown":"conflict");}
 }
 /** A whole number the bridge sent: the WebView's JSON parses one that fits an int, like the -1 of an event or series deletion, as an Integer, which PluginCall.getLong reads as absent. */
 private static long whole(PluginCall c,String key){Object value=c.getData().opt(key);if(!(value instanceof Integer)&&!(value instanceof Long))throw new IllegalArgumentException();return ((Number)value).longValue();}
 @Override protected void handleOnPause(){super.handleOnPause();if(deleteDialog!=null)deleteDialog.dismiss();}
 @Override protected void handleOnDestroy(){if(deleteDialog!=null)deleteDialog.dismiss();super.handleOnDestroy();}
 /** Explicit New Event source initialization; no event is created. */
 @PluginMethod public void prepareAgentSource(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  try{JSObject value=new JSObject(defaultAgentSource().toString());value.put("status","ready");c.resolve(value);}catch(Exception failure){status(c,"unavailable");}
 }
 /** Direct changes only touch events with no attendees, and never add any (see CalendarEventGuard). */
 private static final String NO_ATTENDEES="No attendees are invited, changed or notified.";
 /** Reviews name the calendar and its account. Direct changes only reach the host's local calendar. */
 private String calendarIdentity(){return "Calendar: "+configuration.displayName+"\nAccount: "+configuration.accountName+" (this phone only)";}
 private static String eventTimeDescription(long start,long end,String timeZone){
  String zone=timeZone==null||timeZone.isEmpty()?"UTC":timeZone;
  String pattern="EEE, MMM d yyyy h:mm"+(start%60000!=0||end%60000!=0?":ss":"")+(start%1000!=0||end%1000!=0?".SSS":"")+" a z";
  java.text.DateFormat format=new java.text.SimpleDateFormat(pattern,java.util.Locale.getDefault());format.setTimeZone(TimeZone.getTimeZone(java.time.ZoneId.of(zone)));
  return format.format(new java.util.Date(start))+" — "+format.format(new java.util.Date(end))+"\nTime zone: "+zone;
 }
 private static void agentKeys(org.json.JSONObject value,String... keys)throws Exception{if(value==null||value.length()!=keys.length)throw new IllegalArgumentException();for(String key:keys)if(!value.has(key))throw new IllegalArgumentException();}
 private static String agentText(org.json.JSONObject value,String key,int maximum,boolean empty)throws Exception{Object raw=value.get(key);if(!(raw instanceof String))throw new IllegalArgumentException();String text=(String)raw;if(text.length()>maximum||(!empty&&blank(text))||text.indexOf(0)>=0)throw new IllegalArgumentException();return text;}
 private static long agentInstant(org.json.JSONObject value,String key)throws Exception{String text=agentText(value,key,24,false);long at=java.time.Instant.parse(text).toEpochMilli();String canonical=new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(java.time.Instant.ofEpochMilli(at));if(!text.equals(canonical)||at<0)throw new IllegalArgumentException();return at;}
 private static org.json.JSONObject agentFields(CalendarEventGuard.Snapshot snapshot)throws Exception{return new org.json.JSONObject().put("title",snapshot.event.getAsString("title")).put("description",snapshot.event.getAsString("description")==null?"":snapshot.event.getAsString("description")).put("location",snapshot.event.getAsString("eventLocation")==null?"":snapshot.event.getAsString("eventLocation")).put("start",new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(java.time.Instant.ofEpochMilli(snapshot.event.getAsLong("dtstart")))).put("end",new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(java.time.Instant.ofEpochMilli(snapshot.event.getAsLong("dtend")))).put("timeZone",snapshot.event.getAsString("eventTimezone"));}
 JSObject selectedReadReceipt(ContentResolver resolver,CalendarEventGuard.Snapshot reviewed)throws Exception{
  CalendarEventGuard.Snapshot current=CalendarEventGuard.read(resolver,reviewed.id,reviewed.calendarId);
  if(current==null||!current.revision.equals(reviewed.revision))throw new IllegalStateException("Selected event changed");
  org.json.JSONObject fields=agentFields(current);
  agentKeys(fields,"title","description","location","start","end","timeZone");
  agentText(fields,"title",500,false);agentText(fields,"description",16000,true);agentText(fields,"location",2000,true);
  long begin=agentInstant(fields,"start"),end=agentInstant(fields,"end");
  if(end<=begin||end-begin>370L*86400000)throw new IllegalStateException("Selected event has an invalid time span");
  java.time.ZoneId.of(agentText(fields,"timeZone",128,false));
  JSObject value=statusValue("applied");
  value.put("result",new org.json.JSONObject().put("version",1).put("kind","calendar_read_selected").put("sourceId",Long.toString(current.calendarId))
    .put("eventId",Long.toString(current.id)).put("revision",current.revision).put("fields",fields));
  value.put("feedComplete",true);
  return value;
 }
 @PluginMethod public void cancelAgent(PluginCall c){String id=c.getString("operationId","");getActivity().runOnUiThread(()->{if(id.equals(activeAgentOperation)){activeAgentOperation=null;if(deleteDialog!=null)deleteDialog.dismiss();}status(c,"cancelled");});}
 private static boolean sameAgentFields(org.json.JSONObject a,org.json.JSONObject b){for(String key:new String[]{"title","description","location","start","end","timeZone"})if(!a.optString(key).equals(b.optString(key)))return false;return true;}
 /** Same native provider boundary for reviewed agent operations. No caller flag bypasses confirmation. */
 private org.json.JSONObject defaultAgentSource()throws Exception{
  long id=localCalendar();return new org.json.JSONObject().put("sourceId",Long.toString(id)).put("sourceRevision",CalendarEventGuard.sourceRevision(getContext().getContentResolver(),id,configuration.accountName,configuration.localCalendarName));
 }
 private void executeNext(PluginCall c){
  if(!workflowReadAllowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  if(!deleting.compareAndSet(false,true)){status(c,"busy");return;}
  try{
   org.json.JSONObject operation=c.getObject("operation");agentKeys(operation,"type");
   final String operationId=c.getString("operationId","");if(!operationId.matches("[A-Za-z0-9_-]{1,128}"))throw new IllegalArgumentException();activeAgentOperation=operationId;
   final long now=System.currentTimeMillis();final java.time.ZoneId zone=java.time.ZoneId.systemDefault();
   final org.json.JSONArray sources=new org.json.JSONArray();StringBuilder names=new StringBuilder();
   try(Cursor rows=getContext().getContentResolver().query(CalendarContract.Calendars.CONTENT_URI,new String[]{CalendarContract.Calendars._ID,CalendarContract.Calendars.CALENDAR_DISPLAY_NAME},"visible=1 AND calendar_access_level>=200",null,CalendarContract.Calendars._ID+" ASC")){
    if(rows==null)throw new IllegalStateException();while(rows.moveToNext()){if(sources.length()>=16)throw new IllegalStateException("Too many readable calendars for this review");org.json.JSONObject identity=ai.eliza.plugins.calendar.read.CalendarSourceIdentity.read(getContext().getContentResolver(),rows.getLong(0));sources.put(new org.json.JSONObject().put("id",identity.getString("id")).put("revision",identity.getString("sourceRevision")));if(names.length()>0)names.append("\n");names.append(rows.getString(1)==null?"Calendar":rows.getString(1)).append(" · ").append(identity.getString("account"));if(names.length()>8000)throw new IllegalStateException();}
   }
   final String labels=names.length()==0?"No readable calendars":names.toString();
   final org.json.JSONObject reviewed=ai.eliza.plugins.calendar.read.SelectedCalendarReader.next(getContext().getContentResolver(),sources,now,zone);
   getActivity().runOnUiThread(()->{final java.util.concurrent.atomic.AtomicBoolean delivered=new java.util.concurrent.atomic.AtomicBoolean();final android.app.AlertDialog[] owned={null};final JSObject[] outcome={null};try{
    if(!workflowReadAllowed()||!workflowForeground()||!unlocked()||!java.time.ZoneId.systemDefault().equals(zone)||!operationId.equals(activeAgentOperation))throw new IllegalStateException();
    org.json.JSONObject window=reviewed.getJSONObject("window"),event=reviewed.optJSONObject("event");
    String message="Read only these calendars:\n"+labels+"\n\nSearch window: "+eventTimeDescription(java.time.Instant.parse(window.getString("start")).toEpochMilli(),java.time.Instant.parse(window.getString("end")).toEpochMilli(),zone.getId());
    if(event==null)message+="\n\nNo events were found in this window. Share this result with the connected agent?";
    else message+="\n\n"+event.getString("title")+"\n"+(event.getBoolean("allDay")?("ongoing".equals(event.getString("timing"))?"Ongoing all-day event: ":"Upcoming all-day event: ")+event.getString("start").substring(0,10)+" through "+java.time.Instant.parse(event.getString("end")).atZone(java.time.ZoneOffset.UTC).toLocalDate().minusDays(1):eventTimeDescription(java.time.Instant.parse(event.getString("start")).toEpochMilli(),java.time.Instant.parse(event.getString("end")).toEpochMilli(),zone.getId()))+"\n\nShare only this event’s title and times with the connected agent? No calendar changes are authorized.";
    android.widget.TextView text=new android.widget.TextView(getActivity());text.setText(message);text.setPadding(32,16,32,16);android.widget.ScrollView scroll=new android.widget.ScrollView(getActivity());scroll.addView(text);
    deleteDialog=new android.app.AlertDialog.Builder(getActivity()).setTitle("Share next Calendar event?").setView(scroll).setNegativeButton("Cancel",(dialog,which)->{}).setPositiveButton("Share with agent",(dialog,which)->{try{
     if(!workflowReadAllowed()||!workflowForeground(owned[0])||!unlocked()||!java.time.ZoneId.systemDefault().equals(zone)||!operationId.equals(activeAgentOperation))throw new IllegalStateException();
     org.json.JSONObject current=ai.eliza.plugins.calendar.read.SelectedCalendarReader.next(getContext().getContentResolver(),sources,now,zone);if(!current.toString().equals(reviewed.toString()))throw new IllegalStateException("Calendar result changed");
     org.json.JSONObject shared=new org.json.JSONObject().put("version",1).put("kind","calendar_read_next").put("window",reviewed.getJSONObject("window"));org.json.JSONObject eventResult=reviewed.optJSONObject("event");if(eventResult==null)shared.put("event",org.json.JSONObject.NULL);else{org.json.JSONObject record=new org.json.JSONObject();for(String field:new String[]{"title","start","end","allDay","timing","timeZone"})record.put(field,eventResult.get(field));shared.put("event",record);}JSObject value=new JSObject();value.put("status","applied");value.put("result",shared);outcome[0]=value;
    }catch(Exception changed){outcome[0]=statusValue("conflict");}}).create();owned[0]=deleteDialog;
    deleteDialog.setOnDismissListener(dialog->{if(deleteDialog==owned[0]){deleteDialog=null;activeAgentOperation=null;deleting.set(false);}if(delivered.compareAndSet(false,true))c.resolve(outcome[0]!=null?outcome[0]:statusValue("cancelled"));});deleteDialog.show();
   }catch(Exception failure){if(deleteDialog==owned[0]){deleteDialog=null;activeAgentOperation=null;deleting.set(false);}if(delivered.compareAndSet(false,true))status(c,"unavailable");}});
  }catch(Exception failure){activeAgentOperation=null;deleting.set(false);status(c,"unavailable");}
 }
 @PluginMethod public void executeAgent(PluginCall c){
  if(c.getObject("operation")!=null&&"calendar_read_next".equals(c.getObject("operation").optString("type"))){executeNext(c);return;}
  if(!allowed()){status(c,"permission-required");return;}if(!workflowForeground()||!unlocked()){status(c,"unavailable");return;}
  if(!deleting.compareAndSet(false,true)){status(c,"busy");return;}
  try{
   final String operationId=c.getString("operationId","");if(!operationId.matches("[A-Za-z0-9_-]{1,128}"))throw new IllegalArgumentException();activeAgentOperation=operationId;
   final JSObject operation=c.getObject("operation");final String kind=agentText(operation,"type",40,false);final boolean localCreate="calendar_create_local".equals(kind),create=localCreate||"calendar_create".equals(kind),read="calendar_read_selected".equals(kind),update="calendar_update".equals(kind),remove="calendar_delete".equals(kind);
   if(!create&&!read&&!update&&!remove)throw new IllegalArgumentException();agentKeys(operation,localCreate?new String[]{"type","fields"}:create?new String[]{"type","source","fields"}:update?new String[]{"type","target","fields"}:new String[]{"type","target"});
   final org.json.JSONObject target=localCreate?defaultAgentSource():operation.getJSONObject(create?"source":"target");agentKeys(target,create?new String[]{"sourceId","sourceRevision"}:new String[]{"sourceId","sourceRevision","eventId","revision"});
   final long sourceId=Long.parseLong(agentText(target,"sourceId",128,false));final String sourceRevision=agentText(target,"sourceRevision",64,false);if(!sourceRevision.matches("[a-f0-9]{64}"))throw new IllegalArgumentException();
   if(!sourceRevision.equals(CalendarEventGuard.sourceRevision(getContext().getContentResolver(),sourceId,configuration.accountName,configuration.localCalendarName)))throw new IllegalStateException("Source changed");
   final CalendarEventGuard.Snapshot snapshot=create?null:CalendarEventGuard.read(getContext().getContentResolver(),Long.parseLong(agentText(target,"eventId",128,false)),sourceId);
   if(!create&&(snapshot==null||!snapshot.direct(configuration.accountName,configuration.localCalendarName)||!snapshot.revision.equals(agentText(target,"revision",64,false))||!snapshot.sourceRevision.equals(sourceRevision)))throw new IllegalStateException("Event changed");
   final ContentValues changed=new ContentValues();final org.json.JSONObject fields=create||update?operation.getJSONObject("fields"):null;
   if(fields!=null){agentKeys(fields,"title","description","location","start","end","timeZone");long begin=agentInstant(fields,"start"),end=agentInstant(fields,"end");if(end<=begin||end-begin>370L*86400000)throw new IllegalArgumentException();String zone=agentText(fields,"timeZone",128,false);java.time.ZoneId.of(zone);if(update&&!zone.equals(snapshot.event.getAsString("eventTimezone")))throw new IllegalArgumentException("Timezone change requires separate review");changed.put(CalendarContract.Events.TITLE,agentText(fields,"title",500,false));changed.put(CalendarContract.Events.DESCRIPTION,agentText(fields,"description",16000,true));changed.put(CalendarContract.Events.EVENT_LOCATION,agentText(fields,"location",2000,true));changed.put(CalendarContract.Events.DTSTART,begin);changed.put(CalendarContract.Events.DTEND,end);changed.put(CalendarContract.Events.EVENT_TIMEZONE,zone);changed.put(CalendarContract.Events.CALENDAR_ID,sourceId);}
   final org.json.JSONObject reviewed=fields==null?agentFields(snapshot):fields;
   getActivity().runOnUiThread(()->{final java.util.concurrent.atomic.AtomicBoolean delivered=new java.util.concurrent.atomic.AtomicBoolean();final android.app.AlertDialog[] ownedDialog={null};final boolean[] resolved={false};final JSObject[] outcome={null};try{
    if(!workflowForeground()||!allowed()||!unlocked()||!operationId.equals(activeAgentOperation)){activeAgentOperation=null;deleting.set(false);status(c,"unavailable");return;}
    String action=create?"Create":update?"Update":remove?"Delete":"Share selected";
    String message=calendarIdentity()+"\n"+reviewed.optString("title")+"\n"+eventTimeDescription(agentInstant(reviewed,"start"),agentInstant(reviewed,"end"),reviewed.optString("timeZone"));
    String location=reviewed.optString("location"),description=reviewed.optString("description");
    if(!blank(location))message+="\nLocation: "+location;
    if(!blank(description))message+="\n\n"+description;
    if(!read)message+="\n\n"+NO_ATTENDEES;
    message+=read?"\n\nShare this event with the connected agent?":remove?(deferReviewedDeletion()?"\n\nDelete this event after 10 seconds? You can Undo during that time.":"\n\nDelete this event from this phone? This cannot be undone."):"\n\nSave this event on this phone?";
    android.widget.TextView text=new android.widget.TextView(getActivity());text.setText(message);text.setPadding(32,16,32,16);android.widget.ScrollView scroll=new android.widget.ScrollView(getActivity());scroll.addView(text);
    deleteDialog=new android.app.AlertDialog.Builder(getActivity()).setTitle(action+" calendar event?").setView(scroll).setNegativeButton("Cancel",(dialog,which)->{}).setPositiveButton(read?"Share with agent":action+" event",(dialog,which)->{
     resolved[0]=true;if(!allowed()||!unlocked()||!operationId.equals(activeAgentOperation)){outcome[0]=statusValue("permission-required");return;}
     boolean dispatched=false;
     try{
      if(!sourceRevision.equals(CalendarEventGuard.sourceRevision(getContext().getContentResolver(),sourceId,configuration.accountName,configuration.localCalendarName)))throw new IllegalStateException();
      if(read){
       if(!workflowForeground(ownedDialog[0]))throw new IllegalStateException();
       outcome[0]=selectedReadReceipt(getContext().getContentResolver(),snapshot);
       return;
      }
      if(!create){CalendarEventGuard.Snapshot latest=CalendarEventGuard.read(getContext().getContentResolver(),snapshot.id,sourceId);if(latest==null||!latest.revision.equals(snapshot.revision))throw new IllegalStateException();}
      if(remove&&deferReviewedDeletion()){outcome[0]=enqueueReviewedDeletion(deletionTarget(snapshot),operationId);return;}
      long eventId=create?0:snapshot.id;
      ArrayList<ContentProviderOperation> operations=create?new ArrayList<>():snapshot.assertions();if(create){operations.add(CalendarEventGuard.sourceAssertion(getContext().getContentResolver(),sourceId,sourceRevision));operations.add(ContentProviderOperation.newInsert(CalendarContract.Events.CONTENT_URI).withValues(changed).build());}else if(update)operations.add(ContentProviderOperation.newUpdate(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,eventId)).withValues(changed).withExpectedCount(1).build());else operations.add(ContentProviderOperation.newDelete(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,eventId)).withExpectedCount(1).build());
      dispatched=true;android.content.ContentProviderResult[] result=getContext().getContentResolver().applyBatch(CalendarContract.AUTHORITY,operations);if(create)eventId=ContentUris.parseId(result[result.length-1].uri);
      CalendarEventGuard.Snapshot after=CalendarEventGuard.read(getContext().getContentResolver(),eventId,sourceId);
      if(remove){if(after!=null&&after.event.getAsInteger("deleted")==0)throw new IllegalStateException();}else if(after==null||!after.direct(configuration.accountName,configuration.localCalendarName)||!sameAgentFields(agentFields(after),reviewed))throw new IllegalStateException();
      JSObject value=new JSObject();value.put("status","applied");value.put("result",new org.json.JSONObject().put("version",1).put("kind",kind).put("sourceId",Long.toString(sourceId)).put("eventId",Long.toString(eventId)).put("revision",remove?snapshot.revision:after.revision));outcome[0]=value;
     }catch(android.content.OperationApplicationException conflict){outcome[0]=statusValue("conflict");}catch(Exception failure){outcome[0]=statusValue(dispatched?"unknown":"conflict");}
    }).create();ownedDialog[0]=deleteDialog;deleteDialog.setOnDismissListener(dialog->{if(deleteDialog==ownedDialog[0]){if(operationId.equals(activeAgentOperation))activeAgentOperation=null;deleteDialog=null;deleting.set(false);}if(delivered.compareAndSet(false,true))c.resolve(outcome[0]!=null?outcome[0]:statusValue(resolved[0]?"unknown":"cancelled"));});deleteDialog.show();
   }catch(Exception unavailable){if(deleteDialog==ownedDialog[0]){deleteDialog=null;deleting.set(false);}if(delivered.compareAndSet(false,true))c.resolve(outcome[0]!=null?outcome[0]:statusValue("unavailable"));}});
  }catch(Exception invalid){deleting.set(false);status(c,"conflict");}
 }
 private long localCalendar(){return ai.eliza.plugins.calendar.write.CalendarDestinations.local(getContext().getContentResolver(),configuration);}
 private boolean writable(long id){return ai.eliza.plugins.calendar.write.CalendarDestinations.writable(getContext().getContentResolver(),id);}
 @PluginMethod public void pendingCreations(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  try{JSObject timed=creations.pendingCreations(getContext());JSArray all=new JSArray();org.json.JSONArray first=timed.getJSONArray("creations"),second=optionCreations.pendingCreations(getContext());for(int i=0;i<first.length();i++)all.put(first.get(i));for(int i=0;i<second.length();i++)all.put(second.get(i));JSObject value=statusValue("ready");value.put("creations",all);c.resolve(value);}catch(Exception unavailable){c.reject("Calendar creation recovery unavailable. Nothing was retried.");}
 }
 @PluginMethod public void acknowledgeCreation(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  String resolution=c.getString("resolution","");
  try{
   if(resolution.isEmpty()){optionCreations.acknowledgeEither(getContext(),c.getString("creationId"),creations);status(c,"acknowledged");return;}
   if(!"dismissed".equals(resolution))throw new IllegalArgumentException();
   // The provider is read now; a matching event is acknowledged as saved. Nothing is retried.
   status(c,"saved".equals(optionCreations.dismissEither(getContext(),c.getString("creationId"),creations))?"acknowledged":"dismissed");
  }catch(Exception unavailable){c.reject("Calendar creation receipt could not be acknowledged.");}
 }
 /** Creates one reviewed option event; unknown creations are reconciled, never replayed. */
 @PluginMethod public synchronized void saveOptions(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  try{
   ai.eliza.plugins.calendar.write.CalendarEventOptions options=ai.eliza.plugins.calendar.write.CalendarEventOptions.parse(new org.json.JSONObject(c.getObject("event",new JSObject()).toString()));
   if(creations.owns(getContext(),c.getString("creationId")))throw new IllegalArgumentException("Creation identity already belongs to a timed event");
   String calendar=c.getString("calendarId","local");long calendarId=calendar.equals("local")?localCalendar():Long.parseLong(calendar);
   if(!writable(calendarId)){status(c,"read-only");return;}
   boolean separate=Boolean.TRUE.equals(c.getBoolean("separateCreation"));
   if(!separate&&creations.pendingCreations(getContext()).getJSONArray("creations").length()>0){status(c,"pending-creation");return;}
   c.resolve(optionCreations.create(getContext(),c.getString("creationId"),options.values(calendarId),separate,creations));
  }catch(IllegalArgumentException invalid){c.reject(invalid.getMessage()==null?"Invalid calendar event":invalid.getMessage());}
  catch(CalendarCreationStore.Full full){c.reject(full.getMessage());}
  catch(Exception uncertain){c.reject("Calendar write could not be confirmed. Check creation receipts before retrying.");}
 }
 /** Exact provider option fields for the selected event; this does not change the row. */
 @PluginMethod public void readOptions(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  try(Cursor row=getContext().getContentResolver().query(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,Long.parseLong(c.getString("id",""))),new String[]{CalendarContract.Events.ALL_DAY,CalendarContract.Events.EVENT_TIMEZONE,CalendarContract.Events.RRULE,CalendarContract.Events.DURATION},null,null,null)){
   if(row==null||!row.moveToFirst()){status(c,"missing");return;}
   JSObject value=statusValue("ready");value.put("allDay",row.getInt(0)==1);value.put("timeZone",row.getString(1));value.put("rrule",row.isNull(2)?"":row.getString(2));value.put("duration",row.isNull(3)?"":row.getString(3));c.resolve(value);
  }catch(Exception unavailable){c.reject("Calendar event could not be read");}
 }
 /** Launches an installed editor only. Opened is not a saved-event receipt. */
 @PluginMethod public void insertHandoff(PluginCall c){
  try{
   if(!workflowForeground()){status(c,"unavailable");return;}
   org.json.JSONObject draft=new org.json.JSONObject(c.getObject("event",new JSObject()).toString());
   android.content.Intent intent=ai.eliza.plugins.calendar.write.CalendarInsertHandoff.intent(draft);
   android.content.pm.ResolveInfo editor=getContext().getPackageManager().resolveActivity(intent,0);
   if(editor==null||editor.activityInfo==null||getContext().getPackageName().equals(editor.activityInfo.packageName)){status(c,"unavailable");return;}
   getActivity().startActivity(intent);JSObject value=statusValue("opened");value.put("alertsPrefilled",!ai.eliza.plugins.calendar.write.CalendarInsertHandoff.alertsNeedEditor(draft));c.resolve(value);
  }catch(IllegalArgumentException invalid){status(c,"invalid");}
  catch(android.content.ActivityNotFoundException missing){status(c,"unavailable");}
  catch(Exception unknown){status(c,"unknown");}
 }
 @PluginMethod public synchronized void save(PluginCall c){
  if(!allowed()){status(c,"permission-required");return;}
  String title=c.getString("title",""),body=c.getString("body",""),location=c.getString("location",""),calendar=c.getString("calendarId","local"),id=c.getString("id","");
  Long begin=c.getLong("begin"),end=c.getLong("end");
  if(blank(title)||title.length()>500||body.length()>16000||location.length()>2000||begin==null||end==null||begin<0||end<=begin||end-begin>370L*86400000){c.reject("Invalid calendar event");return;}
  boolean dispatched=false;
  try{
   if(id.isEmpty()&&optionCreations.owns(getContext(),c.getString("creationId"))){c.reject("Creation identity already belongs to an option event");return;}
   long calendarId=calendar.equals("local")?localCalendar():Long.parseLong(calendar);
   if(!writable(calendarId)){c.reject("Calendar is read-only");return;}
   ContentValues values=new ContentValues();values.put(CalendarContract.Events.TITLE,trimSpaces(title));values.put(CalendarContract.Events.DESCRIPTION,body);values.put(CalendarContract.Events.EVENT_LOCATION,location);values.put(CalendarContract.Events.DTSTART,begin);values.put(CalendarContract.Events.DTEND,end);values.put(CalendarContract.Events.EVENT_TIMEZONE,TimeZone.getDefault().getID());
   values.put(CalendarContract.Events.CALENDAR_ID,calendarId);
   Uri uri;
   // The journal raises identity refusals (IllegalArgumentException) before its insert.
   if(id.isEmpty()){dispatched=true;c.resolve(optionCreations.createTimed(getContext(),c.getString("creationId"),values,Boolean.TRUE.equals(c.getBoolean("separateCreation")),creations));return;}
   else {
    long eventId=Long.parseLong(id);if(eventId<=0)throw new IllegalArgumentException();
    JSObject expected=c.getObject("expected");
    if(expected==null){c.reject("Refresh the event before editing");return;}
    CalendarEventGuard.Snapshot snapshot=CalendarEventGuard.read(getContext().getContentResolver(),eventId,calendarId);
    if(snapshot==null||!snapshot.direct(configuration.accountName,configuration.localCalendarName)||!snapshot.visible(expected)||!snapshot.revision.equals(expected.getString("revision",""))){status(c,"conflict");return;}
    values.put(CalendarContract.Events.EVENT_TIMEZONE,snapshot.event.getAsString("eventTimezone"));
    ArrayList<ContentProviderOperation> operations=snapshot.assertions();
    uri=ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI,eventId);
    operations.add(ContentProviderOperation.newUpdate(CalendarContract.Events.CONTENT_URI).withSelection(CalendarContract.Events._ID+"=?",new String[]{id}).withValues(values).withExpectedCount(1).build());
    dispatched=true;try{getContext().getContentResolver().applyBatch(CalendarContract.AUTHORITY,operations);}
    catch(android.content.OperationApplicationException conflict){status(c,"conflict");return;}
   }
   if(uri==null)throw new IllegalStateException("No event URI");
   try(Cursor row=getContext().getContentResolver().query(uri,new String[]{CalendarContract.Events.TITLE,CalendarContract.Events.DTSTART,CalendarContract.Events.DTEND,CalendarContract.Events.DESCRIPTION,CalendarContract.Events.EVENT_LOCATION,CalendarContract.Events.CALENDAR_ID},null,null,null)){
    if(row==null||!row.moveToFirst()||!trimSpaces(title).equals(row.getString(0))||begin!=row.getLong(1)||end!=row.getLong(2)||!body.equals(row.getString(3))||!location.equals(row.getString(4))||calendarId!=row.getLong(5))throw new IllegalStateException("Readback mismatch");
   }
   JSObject value=new JSObject();value.put("status","saved");value.put("id",Long.toString(ContentUris.parseId(uri)));value.put("calendarId",Long.toString(calendarId));c.resolve(value);
  }catch(CalendarCreationStore.Full full){c.reject(full.getMessage());}
  // Refusals raised before dispatch are definite: nothing was written.
  catch(IllegalArgumentException invalid){c.reject(dispatched&&!id.isEmpty()?"Calendar write could not be confirmed. Refresh before retrying.":invalid.getMessage()==null||invalid instanceof NumberFormatException?"Invalid calendar event":invalid.getMessage());}
  catch(IllegalStateException refused){c.reject(dispatched?"Calendar write could not be confirmed. Refresh before retrying.":"Calendar event was not saved. Nothing changed.");}
  catch(Exception e){c.reject("Calendar write could not be confirmed. Refresh before retrying.");}
 }
}
