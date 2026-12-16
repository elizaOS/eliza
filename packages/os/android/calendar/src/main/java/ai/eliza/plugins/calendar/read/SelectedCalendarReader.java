package ai.eliza.plugins.calendar.read;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CalendarContract;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;

/** Selected provider-query boundary. Caller owns authorization and permission checks. */
public final class SelectedCalendarReader {
 private static final long DAY_MILLIS = 86_400_000L;
 private SelectedCalendarReader() {}
 /** A selected calendar is gone, or its account, name, owner or access level changed since review. */
 public static final class SourceChanged extends IllegalStateException {SourceChanged(){super("Selected calendar account changed");}}
 /** More rows than one reviewed read may cover. Nothing is truncated silently. */
 public static final class TooMany extends IllegalStateException {TooMany(String message){super(message);}}
 /** Bounds of one availability read: calendars offered, calendars selected and intervals returned. */
 public static final int AVAILABILITY_SOURCES=64,AVAILABILITY_SELECTED=16,AVAILABILITY_EVENTS=200;
 public static org.json.JSONArray read(ContentResolver resolver,org.json.JSONArray selected,String start,String finish,Integer maximum)throws Exception {
  return read(resolver,selected,start,finish,maximum,null,null,null);
 }
 // spec/calendar/screen/sharing.md, "Story: Let a reviewed step read my phone's calendars for the range I approved"
 public static org.json.JSONArray readWorkflowRange(ContentResolver resolver,org.json.JSONArray selected,
     String start,String finish,Integer maximum,String timeZone)throws Exception {
  return read(resolver,selected,start,finish,maximum,null,null,timeZone==null?null:ZoneId.of(timeZone));
 }
 /** Owner-day all-day membership follows civil dates, while timed events retain instant overlap. */
 public static org.json.JSONArray readOwnerDay(ContentResolver resolver,org.json.JSONArray selected,String start,String finish,Integer maximum,String startDate,String endDateExclusive)throws Exception {
  org.json.JSONArray identities=new org.json.JSONArray(selected.toString()),ids=new org.json.JSONArray();for(int i=0;i<identities.length();i++)ids.put(identities.getJSONObject(i).getString("id"));
  assertSourceIdentities(resolver,identities);
  java.time.LocalDate a=java.time.LocalDate.parse(startDate),b=java.time.LocalDate.parse(endDateExclusive);
  if(!a.toString().equals(startDate)||!b.toString().equals(endDateExclusive)||!b.isAfter(a)||java.time.temporal.ChronoUnit.DAYS.between(a,b)>7)throw new IllegalArgumentException();
  org.json.JSONArray result=read(resolver,ids,start,finish,maximum,a.atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli(),b.atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli(),null);
  assertSourceIdentities(resolver,identities);return result;
 }
 /** Fixed foreground discovery: caller captures native time/zone and reviews the resulting single record. */
 public static org.json.JSONObject next(ContentResolver resolver,org.json.JSONArray sources,long now,java.time.ZoneId zone)throws Exception {
  if(now<0||sources==null||sources.length()>16)throw new IllegalArgumentException();
  assertSourceIdentities(resolver,sources);
  java.time.LocalDate day=java.time.Instant.ofEpochMilli(now).atZone(zone).toLocalDate(),last=day.plusDays(30);
  java.time.format.DateTimeFormatter utc=new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  org.json.JSONObject best=null;long bestStart=Long.MAX_VALUE;java.util.Set<String> seen=new java.util.HashSet<>();
  for(java.time.LocalDate first=day;first.isBefore(last)&&sources.length()>0;first=first.plusDays(6)){
   java.time.LocalDate end=first.plusDays(6).isAfter(last)?last:first.plusDays(6);
   String start=utc.format(first.equals(day)?java.time.Instant.ofEpochMilli(now):first.atStartOfDay(zone).toInstant()),finish=utc.format(end.atStartOfDay(zone).toInstant());
   org.json.JSONArray rows=readOwnerDay(resolver,sources,start,finish,200,first.toString(),end.toString());
   for(int i=0;i<rows.length();i++){
    org.json.JSONObject row=rows.getJSONObject(i);if(!seen.add(row.getString("calendarId")+":"+row.getString("id")+":"+row.getString("start")+":"+row.getString("end")))continue;if(seen.size()>200)throw new TooMany("Discovery exceeds reviewed count");
    boolean allDay=row.getBoolean("allDay");long begin=java.time.Instant.parse(row.getString("start")).toEpochMilli();
    if(allDay&&(begin%86400000!=0||java.time.Instant.parse(row.getString("end")).toEpochMilli()%86400000!=0||java.time.Instant.parse(row.getString("end")).toEpochMilli()<=begin))throw new IllegalStateException("Invalid all-day civil interval");
    if(allDay)begin=java.time.Instant.ofEpochMilli(begin).atZone(java.time.ZoneOffset.UTC).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli();
    else if(begin<now)continue; // A past timed start is not the next upcoming event.
    if(begin<bestStart||(begin==bestStart&&row.getString("id").compareTo(best.getString("eventId"))<0)){
     String revision=null;for(int j=0;j<sources.length();j++)if(sources.getJSONObject(j).getString("id").equals(row.getString("calendarId")))revision=sources.getJSONObject(j).getString("revision");
     if(revision==null)throw new IllegalStateException();
     best=new org.json.JSONObject().put("title",row.getString("title")).put("start",row.getString("start")).put("end",row.getString("end")).put("allDay",allDay).put("timing",allDay&&begin<now?"ongoing":"upcoming").put("timeZone",zone.getId()).put("sourceId",row.getString("calendarId")).put("sourceRevision",revision).put("eventId",row.getString("id"));bestStart=begin;
    }
   }
  }
  assertSourceIdentities(resolver,sources);
  return new org.json.JSONObject().put("version",1).put("kind","calendar_read_next").put("window",new org.json.JSONObject().put("start",utc.format(java.time.Instant.ofEpochMilli(now))).put("end",utc.format(last.atStartOfDay(zone).toInstant())).put("timeZone",zone.getId())).put("event",best==null?org.json.JSONObject.NULL:best);
 }
 public static void assertSourceIdentities(ContentResolver resolver,org.json.JSONArray selected)throws Exception {
  if(selected.length()>16)throw new IllegalArgumentException();
  for(int i=0;i<selected.length();i++){org.json.JSONObject source=selected.getJSONObject(i);String revision=source.getString("revision");if(!revision.matches("[a-f0-9]{64}"))throw new IllegalArgumentException();String current;try{current=CalendarSourceIdentity.read(resolver,Long.parseLong(source.getString("id"))).getString("sourceRevision");}catch(IllegalStateException unavailable){throw new SourceChanged();}if(!revision.equals(current))throw new SourceChanged();}
 }
 /** Calendars the owner may choose for an availability read: every calendar this app may read at
  * free/busy level or above. Name and account are for the on-device picker only. */
 public static org.json.JSONArray availabilitySources(ContentResolver resolver)throws Exception {
  org.json.JSONArray result=new org.json.JSONArray();
  try(Cursor rows=resolver.query(CalendarContract.Calendars.CONTENT_URI,new String[]{CalendarContract.Calendars._ID,CalendarContract.Calendars.CALENDAR_DISPLAY_NAME},
    CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL+">="+CalendarContract.Calendars.CAL_ACCESS_FREEBUSY,null,CalendarContract.Calendars._ID+" ASC")){
   if(rows==null)throw new IllegalStateException("Calendar provider returned no cursor");
   while(rows.moveToNext()){
    if(result.length()>=AVAILABILITY_SOURCES)throw new TooMany("Too many readable calendars");
    org.json.JSONObject identity=CalendarSourceIdentity.read(resolver,rows.getLong(0));String name=rows.getString(1);
    result.put(new org.json.JSONObject().put("id",identity.getString("id")).put("name",name==null?"":name).put("account",identity.getString("account")).put("sourceRevision",identity.getString("sourceRevision")));
   }
  }
  return result;
 }
 /**
  * Free/busy rows of exactly the selected calendars inside [start, finish), at most 7 days. The
  * projection holds only instance times, the all-day flag, availability and status: titles,
  * descriptions, locations and attendees are never queried, so they cannot be returned.
  * All-day instances match the owner's civil dates in {@code zone}. Cancelled events and
  * invitations the owner declined do not occupy time and are skipped. Each row is
  * {start,end,allDay,availability} with availability "busy", "free" or "tentative". Throws
  * {@link SourceChanged} when a selected calendar changed before or during the read and
  * {@link TooMany} above {@link #AVAILABILITY_EVENTS} rows. Callers own permission,
  * foreground and owner-review checks.
  */
 public static org.json.JSONArray readAvailability(ContentResolver resolver,org.json.JSONArray selected,String start,String finish,java.time.ZoneId zone)throws Exception {
  if(selected==null||selected.length()<1||selected.length()>AVAILABILITY_SELECTED||start==null||finish==null||zone==null)throw new IllegalArgumentException("Invalid availability read");
  java.time.format.DateTimeFormatter format=new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  long begin=java.time.Instant.parse(start).toEpochMilli(),end=java.time.Instant.parse(finish).toEpochMilli();
  if(begin<0||!format.format(java.time.Instant.ofEpochMilli(begin)).equals(start)||!format.format(java.time.Instant.ofEpochMilli(end)).equals(finish)||end<=begin||end-begin>7L*86400000)throw new IllegalArgumentException("Invalid availability window");
  java.util.LinkedHashSet<String> ids=new java.util.LinkedHashSet<>();
  for(int i=0;i<selected.length();i++){
   org.json.JSONObject source=selected.getJSONObject(i);
   if(source.length()!=2||!source.has("id")||!source.has("revision"))throw new IllegalArgumentException("Invalid calendar selection");
   String id=source.getString("id");
   if(!id.matches("[1-9][0-9]{0,18}")||!source.getString("revision").matches("[a-f0-9]{64}")||!ids.add(id))throw new IllegalArgumentException("Invalid calendar selection");
  }
  assertSourceIdentities(resolver,selected);
  long civilBegin=java.time.Instant.ofEpochMilli(begin).atZone(zone).toLocalDate().atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli();
  long civilEnd=java.time.Instant.ofEpochMilli(end-1).atZone(zone).toLocalDate().plusDays(1).atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli();
  Uri.Builder uri=CalendarContract.Instances.CONTENT_URI.buildUpon();ContentUris.appendId(uri,Math.min(begin,civilBegin));ContentUris.appendId(uri,Math.max(end,civilEnd));
  String[] arguments=ids.toArray(new String[0]);
  // Selection is enforced in the provider query. Never read other calendars and filter later.
  String selection=CalendarContract.Instances.CALENDAR_ID+" IN ("+String.join(",",java.util.Collections.nCopies(ids.size(),"?"))+") AND "+CalendarContract.Events.DELETED+"=0 AND (("
   +CalendarContract.Instances.ALL_DAY+"=0 AND "+busyOverlap(begin,end)+") OR ("+CalendarContract.Instances.ALL_DAY+"=1 AND "+busyOverlap(civilBegin,civilEnd)+"))";
  String[] projection={CalendarContract.Instances.CALENDAR_ID,CalendarContract.Instances.BEGIN,CalendarContract.Instances.END,CalendarContract.Instances.ALL_DAY,
   CalendarContract.Instances.AVAILABILITY,CalendarContract.Instances.STATUS,CalendarContract.Instances.SELF_ATTENDEE_STATUS};
  org.json.JSONArray events=new org.json.JSONArray();
  try(Cursor rows=resolver.query(uri.build(),projection,selection,arguments,CalendarContract.Instances.BEGIN+" ASC, "+CalendarContract.Instances.END+" ASC")){
   if(rows==null)throw new IllegalStateException("Calendar provider returned no cursor");
   while(rows.moveToNext()){
    if(!ids.contains(Long.toString(rows.getLong(0))))throw new IllegalStateException("Provider returned an unselected calendar");
    if(!rows.isNull(5)&&rows.getInt(5)==CalendarContract.Events.STATUS_CANCELED)continue;
    if(!rows.isNull(6)&&rows.getInt(6)==CalendarContract.Attendees.ATTENDEE_STATUS_DECLINED)continue;
    long a=rows.getLong(1),b=rows.getLong(2);
    if(b<a)throw new IllegalStateException("Invalid provider interval");
    if(events.length()>=AVAILABILITY_EVENTS)throw new TooMany("Availability read exceeds its bound");
    int availability=rows.isNull(4)?CalendarContract.Events.AVAILABILITY_BUSY:rows.getInt(4);
    events.put(new org.json.JSONObject().put("start",format.format(java.time.Instant.ofEpochMilli(a))).put("end",format.format(java.time.Instant.ofEpochMilli(b))).put("allDay",rows.getInt(3)!=0)
     .put("availability",availability==CalendarContract.Events.AVAILABILITY_FREE?"free":availability==CalendarContract.Events.AVAILABILITY_TENTATIVE?"tentative":"busy"));
   }
  }
  // A source that changed while reading invalidates the rows just read.
  assertSourceIdentities(resolver,selected);
  return events;
 }
 /** Strict overlap: an instant (zero-length) event occupies no time. */
 private static String busyOverlap(long begin,long end){return CalendarContract.Instances.BEGIN+"<"+end+" AND "+CalendarContract.Instances.END+">"+begin+" AND "+CalendarContract.Instances.END+">"+CalendarContract.Instances.BEGIN;}
 private static LocalDate workflowDayAt(Instant instant, ZoneId zone) {
  LocalDate day=instant.atZone(zone).toLocalDate();
  // After a midnight rollback, the next date can already have had its first instant.
  while(!day.plusDays(1).atStartOfDay(zone).toInstant().isAfter(instant)) day=day.plusDays(1);
  return day;
 }
 private static org.json.JSONArray read(ContentResolver resolver,org.json.JSONArray selected,
     String start,String finish,Integer maximum,Long civilBegin,Long civilEnd,ZoneId workflowZone)throws Exception {
   if(selected==null||selected.length()<1||selected.length()>16||maximum==null||maximum<1||maximum>200||start==null||finish==null)throw new IllegalArgumentException();
   Instant first=Instant.parse(start),last=Instant.parse(finish);
   long begin=first.toEpochMilli(),end=last.toEpochMilli();
   java.time.format.DateTimeFormatter format=new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter();
   if(begin<0||end>9007199254740991L||!format.format(first).equals(start)||!format.format(last).equals(finish)||!last.isAfter(first)
     ||Duration.between(first,last).compareTo(Duration.ofDays(workflowZone==null?7:8))>0)throw new IllegalArgumentException();
   if(workflowZone!=null){
    if(last.atZone(workflowZone).toLocalDateTime().isAfter(first.atZone(workflowZone).toLocalDateTime().plusDays(7)))
     throw new IllegalArgumentException("Workflow Calendar range exceeds seven local days");
    LocalDate firstDay=workflowDayAt(first,workflowZone);
    // A skipped date may resolve to the first instant of the next civil date.
    while(firstDay.minusDays(1).atStartOfDay(workflowZone).toInstant().equals(first)) firstDay=firstDay.minusDays(1);
    civilBegin=Math.multiplyExact(firstDay.toEpochDay(),DAY_MILLIS);
    civilEnd=Math.multiplyExact(workflowDayAt(last.minusMillis(1),workflowZone).plusDays(1).toEpochDay(),DAY_MILLIS);
   }
   java.util.LinkedHashSet<String> ids=new java.util.LinkedHashSet<>();for(int i=0;i<selected.length();i++){String id=selected.getString(i);if(!id.matches("[1-9][0-9]{0,18}")||Long.parseLong(id)<=0||!ids.add(id))throw new IllegalArgumentException();}
   String[] arguments=ids.toArray(new String[0]);String placeholders=String.join(",",java.util.Collections.nCopies(ids.size(),"?"));
   java.util.Set<String> found=new java.util.HashSet<>();try(Cursor rows=resolver.query(CalendarContract.Calendars.CONTENT_URI,new String[]{CalendarContract.Calendars._ID},CalendarContract.Calendars._ID+" IN ("+placeholders+")",arguments,null)){if(rows==null)throw new IllegalStateException();while(rows.moveToNext())found.add(Long.toString(rows.getLong(0)));}if(!found.equals(ids))throw new IllegalStateException();
   Uri.Builder uri=CalendarContract.Instances.CONTENT_URI.buildUpon();ContentUris.appendId(uri,civilBegin==null?begin:Math.min(begin,civilBegin));ContentUris.appendId(uri,civilEnd==null?end:Math.max(end,civilEnd));
   // Selection is enforced in the provider query. Never read other calendars and filter later.
   String selection=CalendarContract.Instances.CALENDAR_ID+" IN ("+placeholders+") AND "+CalendarContract.Events.DELETED+"=0";
   if(civilBegin!=null){
    // Provider query excludes adjacent all-day dates before any content leaves the reader.
    selection+=" AND (("+CalendarContract.Instances.ALL_DAY+"=0 AND "+overlap(begin,end)+") OR ("+CalendarContract.Instances.ALL_DAY+"=1 AND "+overlap(civilBegin,civilEnd)+"))";
   }
   String[] projection={CalendarContract.Instances.EVENT_ID,CalendarContract.Instances.CALENDAR_ID,CalendarContract.Instances.TITLE,CalendarContract.Instances.BEGIN,CalendarContract.Instances.END,CalendarContract.Instances.ALL_DAY};
   org.json.JSONArray events=new org.json.JSONArray();try(Cursor rows=resolver.query(uri.build(),projection,selection,arguments,CalendarContract.Instances.BEGIN+" ASC, "+CalendarContract.Instances.EVENT_ID+" ASC")){
    if(rows==null)throw new IllegalStateException();while(rows.moveToNext()){
     long a=rows.getLong(3),b=rows.getLong(4);
     boolean allDay=rows.getInt(5)!=0;
     if(b<a)throw new IllegalStateException();
     long rowBegin=a,rowEnd=b,rangeBegin=begin,rangeEnd=end;
     if(allDay&&workflowZone!=null){
      if(a%DAY_MILLIS!=0||b%DAY_MILLIS!=0||b==a)throw new IllegalStateException("Invalid all-day civil interval");
      rowBegin=LocalDate.ofEpochDay(a/DAY_MILLIS).atStartOfDay(workflowZone).toInstant().toEpochMilli();
      rowEnd=LocalDate.ofEpochDay(b/DAY_MILLIS).atStartOfDay(workflowZone).toInstant().toEpochMilli();
     }else if(allDay&&civilBegin!=null){
      rangeBegin=civilBegin;rangeEnd=civilEnd;
     }
     if(rowBegin>=rangeEnd||(rowBegin==rowEnd?rowBegin<rangeBegin:rowEnd<=rangeBegin))continue;
     if(events.length()>=maximum)throw new TooMany("Range exceeds reviewed count");String title=rows.getString(2);if(title==null)title="";if(title.length()>1000||title.indexOf(0)>=0)throw new IllegalStateException();String calendarId=Long.toString(rows.getLong(1));if(!ids.contains(calendarId))throw new IllegalStateException();
     org.json.JSONObject row=new org.json.JSONObject();row.put("id",Long.toString(rows.getLong(0)));row.put("calendarId",calendarId);row.put("title",title);row.put("start",format.format(java.time.Instant.ofEpochMilli(a)));row.put("end",format.format(java.time.Instant.ofEpochMilli(b)));row.put("allDay",rows.getInt(5)!=0);events.put(row);
     if(events.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8).length>65536)throw new IllegalStateException("Range exceeds byte bound");
    }
   }
   return events;
 }
 private static String overlap(long begin,long end){return CalendarContract.Instances.BEGIN+"<"+end+" AND ("+CalendarContract.Instances.END+">"+begin+" OR ("+CalendarContract.Instances.END+"="+CalendarContract.Instances.BEGIN+" AND "+CalendarContract.Instances.BEGIN+">="+begin+"))";}
}
