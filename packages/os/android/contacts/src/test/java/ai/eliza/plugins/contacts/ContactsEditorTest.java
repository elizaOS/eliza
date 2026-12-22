package ai.eliza.plugins.contacts;

import android.content.ContentProvider;
import android.content.ContentProviderOperation;
import android.content.ContentProviderResult;
import android.content.ContentValues;
import android.content.OperationApplicationException;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.provider.ContactsContract;

import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * ContactsEditor against a fake Contacts provider that raises a raw contact's version on every data
 * change, as Android's does: the version digest, draft validation, type names, and saves and
 * removals that are refused as stale without writing when the contact changed.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 29, manifest = Config.NONE)
public final class ContactsEditorTest {
  static void require(boolean yes, String what) { if (!yes) throw new AssertionError(what); }

  /** Raw contacts as {contactId, version}; data rows by ID. A raw contact's contact ID is its own ID plus 100. */
  static final Map<Long, long[]> raws = new TreeMap<>();
  static final Map<Long, Map<String, Object>> data = new TreeMap<>();
  static long nextRaw, nextData;
  /** Runs once when the next batch arrives, before any of its operations: another writer getting in first. */
  static Runnable beforeBatch;
  static boolean refuseReadback;
  static boolean loseBatchReply;
  static int writes;
  static final Map<Long, Long> primaryNames = new HashMap<>();
  /** Choose the shown name as Android's aggregator does for equal sources and writable accounts. */
  static boolean aggregateNames;

  static long addRaw(long contact) {
    long id = ++nextRaw;
    raws.put(id, new long[] { contact > 0 ? contact : id + 100, 1 });
    return id;
  }
  static long addData(long raw, String mime, String value, Integer type, String label) {
    Map<String, Object> row = new HashMap<>();
    for (int column = 1; column <= 15; column++) row.put("data" + column, null);
    row.put("raw_contact_id", raw); row.put("mimetype", mime); row.put("data1", value); row.put("data2", type); row.put("data3", label);
    data.put(++nextData, row);
    raws.get(raw)[1]++;
    return nextData;
  }
  static final String NAME = ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE, PHONE = ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE,
    EMAIL = ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE, NOTE = ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE;

  public static final class Provider extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    private static boolean named(Map<String, Object> row, long contact) {
      return NAME.equals(row.get("mimetype")) && raws.containsKey(row.get("raw_contact_id")) && raws.get(row.get("raw_contact_id"))[0] == contact;
    }
    /** AbstractContactAggregator.processDisplayNameCandidate: a super-primary name first, then the more complex (longer) one. */
    private static Long nameRaw(long contact) {
      if (!aggregateNames) return primaryNames.get(contact);
      Map<String, Object> best = null;
      for (Map<String, Object> row : data.values()) {
        if (!named(row, contact)) continue;
        String label = (String) row.get("data1");
        if (best == null || (label != null && !label.isEmpty() && (superPrimary(row)
            || (!superPrimary(best) && label.length() > ((String) best.get("data1")).length())))) best = row;
      }
      return best == null ? null : (Long) best.get("raw_contact_id");
    }
    private static boolean superPrimary(Map<String, Object> row) { return Integer.valueOf(1).equals(row.get("is_super_primary")); }
    private static String name(long contact) {
      Long selected = nameRaw(contact);
      for (Map<String, Object> row : data.values())
        if (named(row, contact) && (selected == null || selected.equals(row.get("raw_contact_id")))) return (String) row.get("data1");
      return null;
    }
    /** DataRowHandler: a super-primary row clears the flag on the aggregate's other rows of its type. */
    private static void onlySuperPrimary(Map<String, Object> changed) {
      if (!superPrimary(changed)) return;
      long contact = raws.get(changed.get("raw_contact_id"))[0];
      for (Map<String, Object> row : data.values())
        if (row != changed && row.get("mimetype").equals(changed.get("mimetype")) && raws.containsKey(row.get("raw_contact_id"))
            && raws.get(row.get("raw_contact_id"))[0] == contact && superPrimary(row)) row.put("is_super_primary", 0);
    }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
      List<String> path = uri.getPathSegments();
      if (projection == null) projection = new String[] { "_id" };
      MatrixCursor cursor = new MatrixCursor(projection);
      List<Map<String, Object>> rows = new ArrayList<>();
      if (path.get(0).equals("raw_contacts")) {
        if (refuseReadback && path.size() > 1 && Arrays.equals(projection, new String[] { "contact_id" })) throw new SecurityException("Contacts read access changed");
        for (Map.Entry<Long, long[]> raw : raws.entrySet()) {
          if (path.size() > 1 ? !path.get(1).equals(String.valueOf(raw.getKey())) : !args[0].equals(String.valueOf(raw.getValue()[0]))) continue;
          Map<String, Object> row = new HashMap<>();
          row.put("_id", raw.getKey()); row.put("contact_id", raw.getValue()[0]); row.put("version", raw.getValue()[1]);
          rows.add(row);
        }
      } else if (path.get(0).equals("contacts")) {
        long contact = Long.parseLong(path.get(1));
        boolean exists = false;
        for (long[] raw : raws.values()) exists |= raw[0] == contact;
        if (exists) {
          Map<String, Object> row = new HashMap<>();
          row.put("lookup", "key" + contact); row.put("display_name", name(contact)); row.put("starred", 0); row.put("name_raw_contact_id", nameRaw(contact));
          rows.add(row);
        }
      } else {
        for (Map.Entry<Long, Map<String, Object>> entry : data.entrySet()) {
          long[] raw = raws.get(entry.getValue().get("raw_contact_id"));
          if (raw == null || !args[0].equals(String.valueOf(raw[0])) || !args[1].equals(entry.getValue().get("mimetype"))) continue;
          Map<String, Object> row = new HashMap<>(entry.getValue());
          row.put("_id", entry.getKey());
          rows.add(row);
        }
      }
      for (Map<String, Object> row : rows) {
        Object[] values = new Object[projection.length];
        for (int i = 0; i < projection.length; i++) values[i] = row.get(projection[i]);
        cursor.addRow(values);
      }
      return cursor;
    }
    @Override public String getType(Uri uri) { return null; }
    @Override public Uri insert(Uri uri, ContentValues values) {
      writes++;
      if (uri.getPathSegments().get(0).equals("raw_contacts")) return Uri.withAppendedPath(uri, String.valueOf(addRaw(0)));
      long raw = values.getAsLong("raw_contact_id"), id = ++nextData;
      Map<String, Object> row = new HashMap<>();
      for (int column = 1; column <= 15; column++) row.put("data" + column, null);
      for (Map.Entry<String, Object> value : values.valueSet()) row.put(value.getKey(), value.getValue());
      data.put(id, row); raws.get(raw)[1]++; onlySuperPrimary(row);
      return Uri.withAppendedPath(uri, String.valueOf(id));
    }
    @Override public int delete(Uri uri, String selection, String[] args) {
      writes++;
      List<String> path = uri.getPathSegments();
      if (path.get(0).equals("contacts")) {
        long contact = Long.parseLong(path.get(1));
        int before = raws.size();
        raws.values().removeIf(raw -> raw[0] == contact);
        return before - raws.size();
      }
      List<Long> gone = new ArrayList<>();
      for (Map.Entry<Long, Map<String, Object>> entry : data.entrySet()) {
        boolean match = path.size() > 1 ? path.get(1).equals(String.valueOf(entry.getKey()))
          : Arrays.asList(args).subList(0, args.length - 1).contains(String.valueOf(entry.getValue().get("raw_contact_id"))) && args[args.length - 1].equals(entry.getValue().get("mimetype"));
        if (match) gone.add(entry.getKey());
      }
      for (long id : gone) { raws.get(data.remove(id).get("raw_contact_id"))[1]++; }
      return gone.size();
    }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
      long id = Long.parseLong(uri.getLastPathSegment()); Map<String, Object> row = data.get(id);
      if (row == null) return 0;
      writes++;
      for (Map.Entry<String, Object> value : values.valueSet()) row.put(value.getKey(), value.getValue());
      raws.get(row.get("raw_contact_id"))[1]++; onlySuperPrimary(row); return 1;
    }
    @Override public ContentProviderResult[] applyBatch(ArrayList<ContentProviderOperation> operations) throws OperationApplicationException {
      Runnable first = beforeBatch;
      beforeBatch = null;
      if (first != null) first.run();
      ContentProviderResult[] result = super.applyBatch(operations);
      if (loseBatchReply) throw new android.os.DeadObjectException().rethrowAsRuntimeException();
      return result;
    }
  }

  ContactsEditor editor;
  @Before public void provider() {
    raws.clear(); data.clear(); primaryNames.clear(); aggregateNames = false; nextRaw = 0; nextData = 0; beforeBatch = null; refuseReadback = false; loseBatchReply = false; writes = 0;
    ProviderInfo info = new ProviderInfo();
    info.authority = ContactsContract.AUTHORITY;
    Robolectric.buildContentProvider(Provider.class).create(info);
    editor = new ContactsEditor(RuntimeEnvironment.getApplication());
  }
  /** The editor refuses the main thread, which is where Robolectric runs tests. */
  static <T> T off(Callable<T> work) throws Exception {
    java.util.concurrent.ExecutorService thread = Executors.newSingleThreadExecutor();
    try { return thread.submit(work).get(); }
    catch (ExecutionException failed) { throw (Exception) failed.getCause(); }
    finally { thread.shutdown(); }
  }
  static JSONArray list(String key, String... valueThenType) throws Exception {
    JSONArray out = new JSONArray();
    for (int i = 0; i < valueThenType.length; i += 2) out.put(new JSONObject().put(key, valueThenType[i]).put("type", valueThenType[i + 1]));
    return out;
  }
  static ContactsEditor.Draft draft(String name, JSONArray phones, JSONArray emails) { return ContactsEditor.draft(name, phones, emails); }
  static void invalid(String what, Callable<?> attempt) throws Exception {
    try { attempt.call(); } catch (IllegalArgumentException expected) { return; }
    throw new AssertionError(what + " refused");
  }
  JSObject get(String id) throws Exception { return off(() -> editor.get(id, new CancellationSignal())); }

  @Test public void theVersionFollowsEveryRawContactAndItsProviderVersion() {
    String one = ContactsEditor.version(Arrays.asList(new long[] { 4, 7 }, new long[] { 9, 2 }));
    require(ContactsEditor.versionShape(one), "64 hex characters");
    require(one.equals(ContactsEditor.version(Arrays.asList(new long[] { 9, 2 }, new long[] { 4, 7 }))), "read order does not matter");
    require(!one.equals(ContactsEditor.version(Arrays.asList(new long[] { 4, 8 }, new long[] { 9, 2 }))), "a data change raises the version");
    require(!one.equals(ContactsEditor.version(Arrays.asList(new long[] { 4, 7 }))), "an unmerged raw contact changes it");
    require(!one.equals(ContactsEditor.version(Arrays.asList(new long[] { 4, 7 }, new long[] { 9, 2 }, new long[] { 11, 1 }))), "a merged raw contact changes it");
    require(!ContactsEditor.version(Arrays.asList(new long[] { 1, 23 })).equals(ContactsEditor.version(Arrays.asList(new long[] { 12, 3 }))), "pairs cannot run together");
    require(!ContactsEditor.versionShape("abc") && !ContactsEditor.versionShape(null) && !ContactsEditor.versionShape(one.toUpperCase(java.util.Locale.ROOT)), "other strings are not versions");
    require(ContactsEditor.row("12") == 12 && ContactsEditor.row("0") == -1 && ContactsEditor.row("1 ") == -1 && ContactsEditor.row(null) == -1, "contact ids");
  }

  @Test public void draftsAreValidatedAsGivenAndTypesKeepTheirNames() throws Exception {
    ContactsEditor.Draft ok = draft(" Ada ", list("number", "+1 (555) 555-0100", "mobile", "5550101", "custom:Boat"), list("address", "ada@example.test", "work"));
    require(ok.displayName.equals(" Ada ") && ok.phones.size() == 2 && ok.phones.get(1).type.equals("custom:Boat") && ok.emails.get(0).value.equals("ada@example.test"), "kept exactly");
    require(draft("", list("number", "5550101", "home"), new JSONArray()).displayName.isEmpty(), "a number alone is a contact");
    invalid("an empty contact", () -> draft("", new JSONArray(), new JSONArray()));
    invalid("a missing name", () -> draft(null, list("number", "5550101", "home"), new JSONArray()));
    invalid("a blank name", () -> draft("  ", list("number", "5550101", "home"), new JSONArray()));
    invalid("a name over the bound", () -> draft("x".repeat(257), new JSONArray(), new JSONArray()));
    invalid("a control character", () -> draft("Ada\u0000", new JSONArray(), new JSONArray()));
    invalid("a blank number", () -> draft("Ada", list("number", " ", "home"), new JSONArray()));
    invalid("a number over the bound", () -> draft("Ada", list("number", "5".repeat(65), "home"), new JSONArray()));
    invalid("an unknown type", () -> draft("Ada", list("number", "5550101", "satellite"), new JSONArray()));
    invalid("an empty custom label", () -> draft("Ada", list("number", "5550101", "custom:"), new JSONArray()));
    invalid("a phone-only type on an email", () -> draft("Ada", new JSONArray(), list("address", "a@example.test", "pager")));
    invalid("an unknown key", () -> draft("Ada", new JSONArray().put(new JSONObject().put("number", "5550101").put("type", "home").put("primary", true)), new JSONArray()));
    invalid("a missing list", () -> draft("Ada", null, new JSONArray()));
    JSONArray many = new JSONArray();
    for (int i = 0; i < 33; i++) many.put(new JSONObject().put("number", "555010" + i).put("type", "home"));
    invalid("more than 32 numbers", () -> draft("Ada", many, new JSONArray()));

    for (int type = 1; type < ContactsEditor.PHONE_TYPES.length; type++)
      require(ContactsEditor.typeValue(ContactsEditor.PHONE_TYPES, ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, type, null)) == type, "phone type " + type + " round-trips");
    require(ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 2, null).equals("mobile") && ContactsEditor.typeName(ContactsEditor.EMAIL_TYPES, 2, null).equals("work"), "Android's values");
    require(ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 0, "Boat").equals("custom:Boat") && ContactsEditor.typeValue(ContactsEditor.PHONE_TYPES, "custom:Boat") == 0, "custom label kept");
    require(ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 0, " ").equals("other") && ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 99, null).equals("other"), "unlabelled or unknown reads other");
    require(ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 0, null).equals("other") && ContactsEditor.typeName(ContactsEditor.EMAIL_TYPES, 0, null).equals("other"), "a custom type with no label reads other");
    // A stored custom label a draft would refuse must not be offered back: echoing it would fail validation,
    // so it reads "other" like an unlabelled custom type and the untouched row keeps its label.
    require(ContactsEditor.typeName(ContactsEditor.PHONE_TYPES, 0, "Boat\nClub").equals("other")
      && ContactsEditor.typeName(ContactsEditor.EMAIL_TYPES, 0, "Boat\u0007Club").equals("other"), "a custom label with control characters reads other");
  }

  @Test public void aNewContactIsCreatedAndReadBackWithItsVersion() throws Exception {
    JSObject saved = off(() -> editor.save(null, null, draft("Ada Lovelace", list("number", "+15555550100", "mobile", "5550101", "custom:Boat"), list("address", "ada@example.test", "work"))));
    require(saved.getString("status").equals("saved") && saved.getString("id").equals("101"), "saved with the new contact's id");
    JSObject contact = get("101");
    require(contact.length() == 10, "exactly the contract's fields");
    require(contact.getString("displayName").equals("Ada Lovelace") && contact.getString("lookup").equals("key101") && !contact.getBoolean("starred"), "summary");
    require(contact.getJSONArray("phoneNumbers").toString().equals("[{\"number\":\"+15555550100\",\"type\":\"mobile\"},{\"number\":\"5550101\",\"type\":\"custom:Boat\"}]"), "typed numbers");
    require(contact.getJSONArray("emailAddresses").toString().equals("[{\"address\":\"ada@example.test\",\"type\":\"work\"}]"), "typed addresses");
    require(contact.getString("version").equals(saved.getString("version")), "the saved version is the one a read returns");
    require(data.get(3L).get("data3").equals("Boat") && Integer.valueOf(0).equals(data.get(3L).get("data2")), "custom type stored with its label");
    try { get("999"); } catch (ContactsEditor.NotFound expected) { return; }
    throw new AssertionError("a missing contact is not an empty one");
  }

  @Test public void aSaveChangesOnlyWhatDiffersAndReturnsANewVersion() throws Exception {
    long raw = addRaw(0);
    long name = addData(raw, NAME, "Ada", null, null), kept = addData(raw, PHONE, "5550100", 2, null), dropped = addData(raw, PHONE, "5550101", 1, null);
    long mail = addData(raw, EMAIL, "ada@example.test", 2, null);
    String version = get("101").getString("version");
    writes = 0;
    JSObject saved = off(() -> editor.save("101", version, draft("Ada", list("number", "5550100", "mobile", "5550102", "work"), list("address", "ada@example.test", "work"))));
    require(saved.getString("status").equals("saved") && saved.getString("id").equals("101") && !saved.getString("version").equals(version), "saved with a new version");
    require(data.containsKey(name) && data.containsKey(kept) && data.containsKey(mail) && !data.containsKey(dropped), "untouched rows stay; the removed number is deleted");
    require(writes == 2, "one delete and one insert, nothing else");
    JSObject after = get("101");
    require(after.getJSONArray("phoneNumbers").toString().equals("[{\"number\":\"5550100\",\"type\":\"mobile\"},{\"number\":\"5550102\",\"type\":\"work\"}]"), "numbers as saved");
    require(after.getString("version").equals(saved.getString("version")), "current version");

    writes = 0;
    JSObject renamed = off(() -> editor.save("101", saved.getString("version"), draft("Ada King", list("number", "5550100", "mobile", "5550102", "work"), list("address", "ada@example.test", "work"))));
    require(renamed.getString("status").equals("saved") && get("101").getString("displayName").equals("Ada King") && writes == 1 && data.containsKey(name), "the name changes in place");
  }

  @Test public void aDisplayNameRenameClearsPriorNamePartsSoTheProviderReDerivesThem() throws Exception {
    long raw = addRaw(0);
    long name = addData(raw, NAME, "Ada Lovelace", null, null);
    Map<String, Object> row = data.get(name);
    row.put("data2", "Ada"); row.put("data3", "Lovelace"); row.put("data4", "Dr"); row.put("data5", "B"); row.put("data6", "Jr");
    row.put("data7", "AY-da"); row.put("data10", 1);
    String version = get("101").getString("version");
    writes = 0;
    JSObject renamed = off(() -> editor.save("101", version, draft("Ada King", new JSONArray(), new JSONArray())));
    require(renamed.getString("status").equals("saved") && writes == 1, "one in-place name write");
    require("Ada King".equals(row.get("data1")), "the new label is written");
    for (String part : new String[] { "data2", "data3", "data4", "data5", "data6" })
      require(row.get(part) == null, "the prior " + part + " is cleared so the provider splits the new label");
    // The provider's integer column reads back as a long; the value, not the Java box type, is kept.
    require("AY-da".equals(row.get("data7")) && Long.valueOf(1).equals(row.get("data10")), "phonetic and style columns are kept");
  }

  @Test public void committedSavesStillReportSavedWhenReadbackFails() throws Exception {
    refuseReadback = true;
    ContactsEditor.Draft original = draft("Ada", new JSONArray(), new JSONArray());
    JSObject created = off(() -> editor.save(null, null, original));
    require(created.getString("status").equals("saved") && created.isNull("id") && created.isNull("version"), "committed creation with no readback");
    require(raws.size() == 1, "one contact was written");

    String version = get("101").getString("version");
    ContactsEditor.Draft renamed = draft("Ada King", new JSONArray(), new JSONArray());
    JSObject edited = off(() -> editor.save("101", version, renamed));
    require(edited.getString("status").equals("saved") && edited.isNull("id") && edited.isNull("version"), "committed update with no readback");
    require(get("101").getString("displayName").equals("Ada King"), "the update was written");
  }

  @Test public void aLostBatchReplyCannotClaimThatACommittedWriteFailed() throws Exception {
    ContactsEditor.Draft original = draft("Ada", new JSONArray(), new JSONArray());
    loseBatchReply = true;
    JSObject created = off(() -> editor.save(null, null, original));
    require(raws.size() == 1, "creation committed before the reply was lost");
    require(created.getString("status").equals("unknown"), "creation outcome is unknown, not safe to retry");

    String version = get("101").getString("version");
    JSObject edited = off(() -> editor.save("101", version, draft("Ada King", new JSONArray(), new JSONArray())));
    require(get("101").getString("displayName").equals("Ada King"), "edit committed before the reply was lost");
    require(edited.getString("status").equals("unknown"), "edit outcome is unknown");

    String editedVersion = get("101").getString("version");
    JSObject removed = off(() -> editor.remove("101", editedVersion));
    require(raws.isEmpty(), "deletion committed before the reply was lost");
    require(removed.getString("status").equals("unknown"), "deletion outcome is unknown");
  }

  @Test public void mergingOrReplacingRawContactsDuringDeleteMakesItStale() throws Exception {
    long original = addRaw(0);
    long other = addRaw(0);
    String version = get("101").getString("version");

    // Aggregation changes only CONTACT_ID. Neither raw contact's version changes.
    beforeBatch = () -> raws.get(other)[0] = 101;
    JSObject merged = off(() -> editor.remove("101", version));
    require(merged.getString("status").equals("stale") && writes == 0 && raws.size() == 2, "a newly merged contact was not deleted");

    raws.get(other)[0] = 102;
    beforeBatch = () -> {
      raws.get(original)[0] = 102;
      raws.get(other)[0] = 101;
    };
    JSObject replaced = off(() -> editor.remove("101", version));
    require(replaced.getString("status").equals("stale") && writes == 0 && raws.size() == 2, "the replacement contact was not deleted");
  }

  @Test public void aContactThatChangedIsStaleAndNothingIsWritten() throws Exception {
    long raw = addRaw(0);
    addData(raw, NAME, "Ada", null, null);
    addData(raw, PHONE, "5550100", 2, null);
    String version = get("101").getString("version");
    ContactsEditor.Draft edit = draft("Ada", list("number", "5550199", "mobile"), new JSONArray());

    // Changed before the save: refused from the version read.
    addData(raw, EMAIL, "ada@example.test", 1, null);
    writes = 0;
    require(off(() -> editor.save("101", version, edit)).toString().equals("{\"status\":\"stale\"}"), "an old version is stale");
    require(off(() -> editor.remove("101", version)).toString().equals("{\"status\":\"stale\"}"), "and cannot delete");
    require(writes == 0 && data.size() == 3, "nothing written");

    // Changed between the version read and the write: refused by the batch's own assert.
    String current = get("101").getString("version");
    beforeBatch = () -> addData(raw, PHONE, "5550777", 1, null);
    writes = 0;
    require(off(() -> editor.save("101", current, edit)).toString().equals("{\"status\":\"stale\"}"), "a concurrent change is stale");
    require(writes == 0 && data.size() == 4, "the other writer's row is all that changed");
    String latest = get("101").getString("version");
    beforeBatch = () -> raws.get(raw)[1]++;
    require(off(() -> editor.remove("101", latest)).getString("status").equals("stale") && raws.containsKey(raw), "a concurrent change keeps the contact");

    // A merged raw contact changes the version too.
    String merged = get("101").getString("version");
    addRaw(101);
    require(off(() -> editor.save("101", merged, edit)).getString("status").equals("stale"), "a newly merged raw contact is a change");
  }

  @Test public void removalNeedsTheCurrentVersionAndReportsAMissingContact() throws Exception {
    long raw = addRaw(0);
    addData(raw, NAME, "Ada", null, null);
    String version = get("101").getString("version");
    require(off(() -> editor.save("555", version, draft("Ada", new JSONArray(), new JSONArray()))).toString().equals("{\"status\":\"not-found\"}"), "saving a missing contact");
    require(off(() -> editor.remove("555", version)).toString().equals("{\"status\":\"not-found\"}"), "removing a missing contact");
    require(off(() -> editor.remove("101", version)).toString().equals("{\"status\":\"deleted\"}") && raws.isEmpty(), "deleted");
    require(off(() -> editor.remove("101", version)).getString("status").equals("not-found"), "already gone");
    invalid("a version of another shape", () -> off(() -> editor.remove("101", "1")));
    invalid("a save without a version", () -> off(() -> editor.save("101", null, draft("Ada", new JSONArray(), new JSONArray()))));
  }

  @Test public void aContactLargerThanTheEditorReadsIsRefusedNotClipped() throws Exception {
    long raw = addRaw(0);
    addData(raw, NAME, "Ada", null, null);
    for (int i = 0; i < 33; i++) addData(raw, PHONE, "55501" + i, 2, null);
    try { get("101"); throw new AssertionError("33 numbers are not shown as 32"); }
    catch (ContactsEditor.Incomplete partial) { require(partial.reason.equals("too-many-fields"), "typed reason"); }
    String version = ContactsEditor.version(Arrays.asList(new long[] { raw, raws.get(raw)[1] }));
    writes = 0;
    require(off(() -> editor.save("101", version, draft("Ada", new JSONArray(), new JSONArray()))).getString("status").equals("stale") && writes == 0, "and cannot be overwritten");
  }
  static ContactsEditor.Draft structured(String display, String given, String family, String notes, JSONArray phones, JSONArray emails) {
    return ContactsEditor.draft(display, phones, emails, given, family, notes);
  }
  static JSONObject request(String name) throws Exception {
    return new JSONObject().put("displayName", name).put("phoneNumbers", new JSONArray()).put("emailAddresses", new JSONArray());
  }
  @Test public void structuredNamesAndPrivateNotesAreCreatedAndReadBack() throws Exception {
    ContactsEditor.Draft draft = structured("", "Ada", "Lovelace", "  first\nsecond\tline\r\n", list("number", "5550100", "custom:Boat"), list("address", "ada@example.test", "work"));
    JSObject result = off(() -> editor.save(null, null, draft));
    require(result.getString("status").equals("saved"), "created");
    JSObject contact = get(result.getString("id"));
    require(contact.getString("givenName").equals("Ada") && contact.getString("familyName").equals("Lovelace"), "actual structured columns read back");
    require(contact.getString("notes").equals("  first\nsecond\tline\r\n"), "note whitespace kept");
    require(data.get(2L).get("mimetype").equals(NOTE), "note is a distinct provider row");
    require(data.get(3L).get("data3").equals("Boat"), "custom phone type kept");
    require(data.get(1L).get("data1") == null, "the editor does not build or split a display label");
  }
  @Test public void bridgePayloadBoundsAndExplicitEmptyValuesAreStrict() throws Exception {
    ContactsEditor.Draft value = ContactsEditor.draft(request("Ada").put("id", "101").put("version", "a".repeat(64)).put("givenName", "").put("notes", ""));
    require(value.givenName.equals("") && value.familyName == null && value.notes.equals(""), "clear differs from omission");
    require(ContactsEditor.draft(request("Ada")).notes == null, "omitted notes stay omitted");
    invalid("null note", () -> ContactsEditor.draft(request("Ada").put("notes", JSONObject.NULL)));
    invalid("non-text name", () -> ContactsEditor.draft(request("Ada").put("givenName", 4)));
    invalid("unknown key", () -> ContactsEditor.draft(request("Ada").put("extra", "x")));
    invalid("note bound", () -> ContactsEditor.draft(request("Ada").put("notes", "x".repeat(ContactsEditor.MAX_NOTES + 1))));
    invalid("note controls", () -> ContactsEditor.draft(request("Ada").put("notes", "bad\u0000note")));
    invalid("numeric id", () -> ContactsEditor.draft(request("Ada").put("id", 101).put("version", "a".repeat(64))));
    invalid("version without id", () -> ContactsEditor.draft(request("Ada").put("version", "a".repeat(64))));
    invalid("empty actual structured creation", () -> ContactsEditor.draft(request("not a component").put("givenName", "").put("familyName", "")));
  }
  @Test public void omissionAndSingleComponentEditsKeepMergedNamesPhotosLabelsAndOtherRows() throws Exception {
    long first = addRaw(0), second = addRaw(101); primaryNames.put(101L, second);
    long otherName = addData(first, NAME, "Other account label", null, null);
    long name = addData(second, NAME, "Dr Ada M Lovelace PhD", null, null);
    data.get(name).put("data2", "Ada"); data.get(name).put("data3", "Lovelace"); data.get(name).put("data4", "Dr");
    data.get(name).put("data5", "M"); data.get(name).put("data6", "PhD"); data.get(name).put("data7", "phonetic");
    data.get(name).put("data10", 1L); data.get(name).put("is_primary", 1L); data.get(name).put("data14", "unmodelled");
    long note = addData(second, NOTE, "private", null, null), photo = addData(first, "vnd.android.cursor.item/photo", "photo", null, null);
    long phone = addData(first, PHONE, "5550100", 0, "Boat"), email = addData(second, EMAIL, "ada@example.test", 2, null);
    Map<String, Object> beforeName = new HashMap<>(data.get(name)), beforeOther = new HashMap<>(data.get(otherName)), beforePhoto = new HashMap<>(data.get(photo));
    JSObject current = get("101");
    require(current.getString("givenName").equals("Ada") && current.getString("notes").equals("private"), "chosen provider name, not a split label");
    ContactsEditor.Draft unchanged = draft(current.getString("displayName"), list("number", "5550100", "custom:Boat"), list("address", "ada@example.test", "work"));
    writes = 0;
    JSObject kept = off(() -> editor.save("101", current.getString("version"), unchanged));
    require(kept.getString("status").equals("saved") && writes == 0 && data.get(note).get("data1").equals("private"), "omission writes no name or note");
    ContactsEditor.Draft edited = structured(current.getString("displayName"), "Augusta", null, null, list("number", "5550100", "custom:Boat"), list("address", "ada@example.test", "work"));
    JSObject changed = off(() -> editor.save("101", current.getString("version"), edited));
    require(changed.getString("status").equals("saved") && writes == 1, "one selected row updated");
    beforeName.put("data2", "Augusta"); beforeName.put("is_primary", 1); beforeName.put("is_super_primary", 1);
    require(data.get(name).equals(beforeName), "middle, prefix, suffix, phonetic, styles and unknown columns kept; the linked edit is the shown name");
    require(data.get(otherName).equals(beforeOther) && data.get(photo).equals(beforePhoto), "other raw name and photo untouched");
    require(data.containsKey(phone) && data.containsKey(email) && data.get(phone).get("data3").equals("Boat"), "number and email row identity and label kept");
    require(get("101").getString("familyName").equals("Lovelace") && get("101").getString("givenName").equals("Augusta"), "only requested component changes");
  }
  @Test public void explicitClearsChangeOnlyTheirValueAndStaleNotesNeverOverwriteAnotherWriter() throws Exception {
    long raw = addRaw(0), name = addData(raw, NAME, "Ada Lovelace", null, null), note = addData(raw, NOTE, "private", null, null);
    data.get(name).put("data2", "Ada"); data.get(name).put("data3", "Lovelace"); data.get(name).put("data5", "M");
    data.get(note).put("data2", "unrelated note metadata");
    String version = get("101").getString("version"); writes = 0;
    ContactsEditor.Draft cleared = structured("Ada Lovelace", "", null, "", new JSONArray(), new JSONArray());
    JSObject result = off(() -> editor.save("101", version, cleared));
    require(result.getString("status").equals("saved") && writes == 2, "only selected name and note rows written");
    require(get("101").getString("givenName").equals("") && get("101").getString("familyName").equals("Lovelace"), "empty given name preserves omitted family");
    require(data.get(name).get("data5").equals("M") && data.get(note).get("data2").equals("unrelated note metadata") && get("101").getString("notes").equals(""), "clear does not remove unrelated values or row");
    String current = get("101").getString("version"); writes = 0;
    beforeBatch = () -> { data.get(note).put("data1", "another writer"); raws.get(raw)[1]++; };
    JSObject stale = off(() -> editor.save("101", current, structured("Ada Lovelace", null, null, "replace", new JSONArray(), new JSONArray())));
    require(stale.getString("status").equals("stale") && writes == 0 && get("101").getString("notes").equals("another writer"), "atomic version assertions refuse the whole stale write");
  }
  @Test public void ambiguousOrUnwritableNotesAreOmittedWhileTheRestOfTheContactStaysEditable() throws Exception {
    long google = addRaw(0), local = addRaw(101); addData(google, NAME, "Ada", null, null);
    long one = addData(google, NOTE, "one", null, null), two = addData(local, NOTE, "", null, null);
    JSObject linked = get("101");
    require(!linked.has("notes") && linked.getString("givenName").equals("") && linked.has("version"), "only the notes field is unavailable");
    writes = 0;
    JSObject result = off(() -> editor.save("101", linked.getString("version"), draft("Ada", list("number", "5550100", "mobile"), new JSONArray())));
    require(result.getString("status").equals("saved") && writes == 1 && data.get(one).get("data1").equals("one") && data.get(two).get("data1").equals(""), "a phone edit saves and keeps every note row");
    String current = result.getString("version"); writes = 0;
    JSObject flattened = off(() -> editor.save("101", current, structured("Ada", null, null, "merged", list("number", "5550100", "mobile"), new JSONArray())));
    require(flattened.getString("status").equals("failed") && writes == 0 && data.get(one).get("data1").equals("one"), "a save that supplies notes is refused, nothing written");

    long raw = addRaw(0); long note = addData(raw, NOTE, "form\ffeed", null, null);
    JSObject imported = get("103");
    require(!imported.has("notes") && imported.getJSONArray("phoneNumbers").length() == 0, "a note with control characters is omitted, not refused");
    JSObject overwrite = off(() -> editor.save("103", imported.getString("version"), structured("", null, null, "clean", list("number", "5550101", "home"), new JSONArray())));
    require(overwrite.getString("status").equals("failed") && data.get(note).get("data1").equals("form\ffeed"), "it is never overwritten from an omitted field");

    long longRaw = addRaw(0); addData(longRaw, PHONE, "5550102", 2, null);
    String longNote = "x".repeat(ContactsEditor.MAX_NOTES + 1); long kept = addData(longRaw, NOTE, longNote, null, null);
    JSObject tooLong = get(String.valueOf(longRaw + 100));
    require(!tooLong.has("notes") && tooLong.getJSONArray("phoneNumbers").length() == 1, "a note over the bound is omitted, not clipped or refused");
    JSObject clipped = off(() -> editor.save(String.valueOf(longRaw + 100), tooLong.getString("version"), structured("", null, null, "x", list("number", "5550102", "mobile"), new JSONArray())));
    require(clipped.getString("status").equals("failed") && data.get(kept).get("data1").equals(longNote), "and never overwritten");
  }
  @Test public void renamingALinkedContactMakesTheEditedNameTheOneAndroidShows() throws Exception {
    aggregateNames = true;
    long local = addRaw(0), google = addRaw(101);
    long localName = addData(local, NAME, "Robert Smith", null, null), googleName = addData(google, NAME, "Robert Smith", null, null);
    JSObject before = get("101");
    require(before.getString("displayName").equals("Robert Smith"), "the first equal name is shown");
    JSObject renamed = off(() -> editor.save("101", before.getString("version"), draft("Bob Smith", new JSONArray(), new JSONArray())));
    require(renamed.getString("status").equals("saved") && "Bob Smith".equals(data.get(localName).get("data1")), "the shown raw contact's name row is written");
    require(get("101").getString("displayName").equals("Bob Smith"), "the shorter new name is not hidden by the other raw contact's old name");
    require("Robert Smith".equals(data.get(googleName).get("data1")), "the other raw contact's name is kept");
    JSObject again = get("101");
    JSObject back = off(() -> editor.save("101", again.getString("version"), draft("Rob", new JSONArray(), new JSONArray())));
    require(back.getString("status").equals("saved") && get("101").getString("displayName").equals("Rob"), "a later rename also wins");
  }
  /** The same drafts as contactDraftProblem's create/update cases in native-address-book.test.ts. */
  @Test public void newContactNamesFollowStructuredFieldsWhileEditsMayOmitStoredComponents() throws Exception {
    invalid("a new label with empty structured names", () -> ContactsEditor.draft(request("Ada").put("givenName", "").put("familyName", "")));
    invalid("a new label with one empty structured name", () -> ContactsEditor.draft(request("Ada").put("givenName", "")));
    invalid("the native save", () -> off(() -> editor.save(null, null, structured("Ada", "", "", null, new JSONArray(), new JSONArray()))));
    require(ContactsEditor.draft(request("").put("givenName", "Ada")).named() && ContactsEditor.draft(request("Ada")).named(), "a structured or display name");
    require(ContactsEditor.draft(request("Ada").put("givenName", "").put("phoneNumbers", list("number", "5550100", "mobile"))).phones.size() == 1, "a number is content");
    require(ContactsEditor.draft(request("Ada").put("id", "101").put("version", "a".repeat(64)).put("givenName", "")).givenName.isEmpty(), "an edit clearing one component keeps the omitted one");
  }

}
