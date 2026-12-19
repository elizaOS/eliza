package ai.eliza.plugins.securestore.nativeonly;

import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

/** Multi-binding entries on the real Keystore with synthetic values and an unauthenticated
 * test-only key. Authentication-bound policies are covered by the policy assertions below. */
public final class PasswordVaultEntriesInstrumentedTest {
  private static final String APP = "android://abababababababababababababababababababababababababababababababab@com.example.synthetic";

  @Test public void openSavedPasswordsOnADeviceWithoutAScreenLock() throws Exception {
    android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    android.app.KeyguardManager guard = context.getSystemService(android.app.KeyguardManager.class);
    org.junit.Assume.assumeFalse("Run on an unlocked fixture with no PIN", guard.isDeviceSecure());
    assertTrue(PasswordVaultStore.deviceUnlockedNow(context));
    File root = new File(context.getNoBackupFilesDir(), "password-no-lock-" + UUID.randomUUID());
    String alias = "eliza.password-no-lock." + UUID.randomUUID();
    byte[] aad = "fixture-host/passwords/no-lock".getBytes(StandardCharsets.UTF_8);
    String secret = "synthetic-no-lock-7Q";
    PasswordVaultStore vault = new PasswordVaultStore(root, alias, aad, PasswordVaultStore.KeyPolicy.deviceUnlocked(context));
    try {
      String id = vault.saveEntry(null, "Fixture", "fixture-user", Arrays.asList("https://fixture.example.test"), secret);
      KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
      keys.load(null);
      assertNull(keys.getKey(alias, null).getEncoded());
      assertFalse(vault.keyProtection().isUserAuthenticationRequired());
      assertFalse(new String(Files.readAllBytes(new File(root, "vault.enc").toPath()), StandardCharsets.ISO_8859_1).contains(secret));
      PasswordVaultStore reopened = new PasswordVaultStore(root, alias, aad, PasswordVaultStore.KeyPolicy.deviceUnlocked(context));
      assertFalse(reopened.entries().getJSONObject(0).has("password"));
      assertEquals(secret, reopened.get(id).getString("password"));
      File marker = new File(root, "vault.device-unlocked-v1");
      assertTrue(marker.delete());
      try { vault.entries(); fail("Marker-less key with records accepted"); }
      catch (java.io.IOException expected) { assertEquals("Device-unlocked key provenance is missing", expected.getMessage()); }
      vault.destroy();
      vault.saveEntry(null, "Orphan", "fixture-user", Arrays.asList("https://fixture.example.test"), secret);
      assertTrue(new File(root, "vault.enc").delete());
      new File(root, "vault.enc.bak").delete();
      assertTrue(marker.delete());
      String recovered = vault.saveEntry(null, "Recovered", "fixture-user", Arrays.asList("https://fixture.example.test"), secret);
      assertEquals(secret, vault.get(recovered).getString("password"));
      assertTrue(marker.exists());
    } finally { vault.destroy(); }
  }

  private static String repeat(char value, int count) {
    char[] chars = new char[count]; Arrays.fill(chars, value); return new String(chars);
  }

  @Test public void derivedLabelsFromLongHostsFitTheLabelLimit() throws Exception {
    String pair = repeat('a', PasswordVaultStore.MAX_LABEL - 1) + "\uD83D\uDE00" + "b";
    assertEquals(PasswordVaultStore.MAX_LABEL - 1, PasswordVaultStore.derivedLabel(pair).length());
    String exact = repeat('a', PasswordVaultStore.MAX_LABEL - 2) + "\uD83D\uDE00" + "b";
    assertEquals(exact.substring(0, PasswordVaultStore.MAX_LABEL), PasswordVaultStore.derivedLabel(exact));
    File root = new File(InstrumentationRegistry.getInstrumentation().getTargetContext().getNoBackupFilesDir(), "password-long-host-" + UUID.randomUUID());
    File restoredRoot = new File(root.getParentFile(), root.getName() + "-restored");
    String alias = "eliza.password-long-host-test." + UUID.randomUUID();
    String restoredAlias = alias + ".restored";
    byte[] aad = "fixture-host/passwords/long-host".getBytes(StandardCharsets.UTF_8);
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null);
    try {
      PasswordVaultStore vault = new PasswordVaultStore(root, alias, aad, (PasswordVaultStore.KeyPolicy) null);
      String host = repeat('a', 63) + "." + repeat('b', 63) + "." + repeat('c', 63) + ".example.test";
      String origin = "https://" + host;
      assertTrue(origin.length() > PasswordVaultStore.MAX_LABEL);
      vault.save(null, origin, "long-host-user", "synthetic-long-host");
      String label = vault.entries().getJSONObject(0).getString("label");
      assertEquals(origin.substring(0, PasswordVaultStore.MAX_LABEL), label);
      JSONObject exported = vault.exportEntries().getJSONObject(0);
      assertEquals(label, exported.getString("label"));
      PasswordVaultStore restored = new PasswordVaultStore(restoredRoot, restoredAlias, aad, (PasswordVaultStore.KeyPolicy) null);
      restored.saveEntry(null, exported.getString("label"), exported.getString("username"),
        PasswordVaultStore.bindings(exported), exported.getString("password"));
      assertEquals(label, restored.entries().getJSONObject(0).getString("label"));
      try { vault.saveEntry(null, repeat('x', PasswordVaultStore.MAX_LABEL + 1), "u", Arrays.asList("https://example.test"), "x"); fail("Accepted oversized typed label"); }
      catch (java.io.IOException expected) {}
    } finally {
      for (File dir : new File[] {root, restoredRoot}) {
        File[] files = dir.listFiles(); if (files != null) for (File file : files) file.delete(); dir.delete();
      }
      if (keys.containsAlias(alias)) keys.deleteEntry(alias);
      if (keys.containsAlias(restoredAlias)) keys.deleteEntry(restoredAlias);
    }
  }

  @Test public void entriesKeepBindingsAndNeverExposePasswords() throws Exception {
    File root = new File(InstrumentationRegistry.getInstrumentation().getTargetContext().getNoBackupFilesDir(), "password-entries-" + UUID.randomUUID());
    String alias = "eliza.password-entries-test." + UUID.randomUUID();
    byte[] aad = "fixture-host/passwords/v1".getBytes(StandardCharsets.UTF_8);
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null);
    try {
      PasswordVaultStore vault = new PasswordVaultStore(root, alias, aad, (PasswordVaultStore.KeyPolicy) null);
      String secret = "synthetic-entry-value-7Q";
      String id = vault.saveEntry(null, "Example", "fixture-user", Arrays.asList("https://Example.test/", APP, "https://example.test"), secret);
      JSONArray entries = vault.entries();
      assertEquals(1, entries.length());
      JSONObject entry = entries.getJSONObject(0);
      assertFalse(entry.has("password"));
      assertFalse(entries.toString().contains(secret));
      assertEquals("Example", entry.getString("label"));
      assertEquals(Arrays.asList("https://example.test", APP), PasswordVaultStore.bindings(entry));
      assertFalse(new String(Files.readAllBytes(new File(root, "vault.enc").toPath()), StandardCharsets.ISO_8859_1).contains(secret));
      // list() reports the primary web origin.
      assertEquals("https://example.test", vault.list().getJSONObject(0).getString("origin"));
      // A null password keeps the stored value on update.
      vault.saveEntry(id, "Renamed", "fixture-user", Arrays.asList(APP), null);
      assertEquals(secret, vault.get(id).getString("password"));
      assertEquals("", vault.list().getJSONObject(0).getString("origin"));
      try { vault.saveEntry(null, "No password", "u", Arrays.asList("https://example.test"), null); fail("Created without a password"); } catch (java.io.IOException expected) {}
      try { vault.saveEntry(null, "Bad", "u", Arrays.asList("http://example.test"), "x"); fail("Accepted HTTP"); } catch (java.io.IOException expected) {}
      try { vault.saveEntry(null, " ", "u", Arrays.asList("https://example.test"), "x"); fail("Accepted empty name"); } catch (java.io.IOException expected) {}
      // Single-origin records appear with one derived binding.
      String singleOrigin = vault.save(null, "https://single.example.test", "single-user", "synthetic-single");
      for (int i = 0; i < vault.entries().length(); i++) {
        JSONObject item = vault.entries().getJSONObject(i);
        if (item.getString("id").equals(singleOrigin)) assertEquals(Arrays.asList("https://single.example.test"), PasswordVaultStore.bindings(item));
      }
      JSONArray exported = vault.exportEntries();
      assertEquals(2, exported.length());
      assertEquals("Renamed", exported.getJSONObject(0).getString("label"));
      assertEquals(secret, exported.getJSONObject(0).getString("password"));
      assertEquals("https://single.example.test", exported.getJSONObject(1).getString("label"));
      assertEquals("synthetic-single", exported.getJSONObject(1).getString("password"));
      // A readable vault is never reset.
      assertFalse(vault.unrecoverable());
      try { vault.resetUnrecoverable(); fail("Reset a readable vault"); } catch (java.io.IOException expected) { assertEquals("Saved passwords are not damaged", expected.getMessage()); }
      assertTrue(vault.entries().length() > 0);
      vault.delete(id); vault.delete(singleOrigin);
      assertEquals(0, vault.entries().length());
      // A reviewed import is one transaction against the current vault. A row
      // added since review is skipped; neither it nor repeated rows are overwritten.
      String retained = vault.saveEntry(null, "Retained", "same-user", Arrays.asList("https://example.test"), secret);
      JSONArray incoming = new JSONArray()
        .put(new JSONObject().put("label", "Replace").put("origin", "https://EXAMPLE.test:443/").put("username", "same-user").put("password", "must-not-replace"))
        .put(new JSONObject().put("label", "New").put("origin", "https://new.test").put("username", "new-user").put("password", "synthetic-import"))
        .put(new JSONObject().put("label", "Duplicate").put("origin", "https://new.test").put("username", "new-user").put("password", "must-not-replace"));
      assertEquals(1, vault.addWebsiteEntries(incoming));
      assertEquals(secret, vault.get(retained).getString("password"));
      byte[] committed = Files.readAllBytes(new File(root, "vault.enc").toPath());
      // A late invalid row must not leave the earlier valid row partially saved.
      JSONArray invalidBatch = new JSONArray()
        .put(new JSONObject().put("label", "Valid first").put("origin", "https://first.test").put("username", "u").put("password", "synthetic"))
        .put(new JSONObject().put("label", "Invalid last").put("origin", "http://last.test").put("username", "u").put("password", "synthetic"));
      try { vault.addWebsiteEntries(invalidBatch); fail("Accepted invalid batch"); } catch (java.io.IOException expected) {}
      assertArrayEquals(committed, Files.readAllBytes(new File(root, "vault.enc").toPath()));
      PasswordVaultStore reopened = new PasswordVaultStore(root, alias, aad, (PasswordVaultStore.KeyPolicy) null);
      assertEquals(2, reopened.entries().length());
      JSONArray oversized = new JSONArray();
      for (int i = 0; i < PasswordVaultStore.MAX_ENTRIES; i++) oversized.put(new JSONObject()
        .put("label", "Synthetic").put("origin", "https://capacity.test").put("username", "u" + i).put("password", "synthetic"));
      try { reopened.addWebsiteEntries(oversized); fail("Partially imported an oversized batch"); }
      catch (java.io.IOException expected) { assertEquals("Password vault is full", expected.getMessage()); }
      assertArrayEquals(committed, Files.readAllBytes(new File(root, "vault.enc").toPath()));
      JSONArray imported = reopened.entries();
      for (int i = 0; i < imported.length(); i++) reopened.delete(imported.getJSONObject(i).getString("id"));
      // Re-opening an alias under a different policy is refused rather than silently re-keyed.
      try { new PasswordVaultStore(root, alias, aad, new PasswordVaultStore.KeyPolicy(60, true)).entries(); fail("Policy mismatch accepted"); }
      catch (java.io.IOException expected) {}
      // A lost key leaves undecryptable records: reported as KeyLost, then deletable.
      vault.saveEntry(null, "Lost", "fixture-user", Arrays.asList("https://example.test"), secret);
      keys.deleteEntry(alias);
      try { vault.entries(); fail("Read without a key"); } catch (PasswordVaultStore.KeyLost expected) {}
      try { vault.keyProtection(); fail("Created a replacement key over lost-key records"); } catch (PasswordVaultStore.KeyLost expected) {}
      assertFalse(keys.containsAlias(alias));
      assertTrue(vault.unrecoverable());
      vault.resetUnrecoverable();
      assertFalse(new File(root, "vault.enc").exists());
      assertFalse(vault.unrecoverable());
      assertEquals(0, vault.entries().length());
      try { vault.keyProtection(); fail("Reported a key that does not exist"); } catch (PasswordVaultStore.KeyLost expected) {}
      vault.saveEntry(null, "Fresh", "fixture-user", Arrays.asList("https://example.test"), secret);
      assertEquals(1, vault.entries().length());
      // Every write moves the revision. A stale or missing record writes nothing.
      JSONObject created = vault.commitEntry(null, 0, "Revised", "revision-user", Arrays.asList("https://revision.test"), secret);
      String revised = created.getString("id");
      assertEquals(1, created.getLong("revision"));
      assertFalse(created.has("password"));
      assertEquals(2, vault.commitEntry(revised, 1, "Renamed", "revision-user", Arrays.asList("https://revision.test"), null).getLong("revision"));
      assertEquals(secret, vault.get(revised).getString("password"));
      vault.saveEntry(revised, "Elsewhere", "revision-user", Arrays.asList("https://revision.test"), null);
      assertEquals(3, vault.get(revised).getLong("revision"));
      byte[] current = Files.readAllBytes(new File(root, "vault.enc").toPath());
      try { vault.commitEntry(revised, 2, "Lost", "revision-user", Arrays.asList("https://revision.test"), "must-not-replace"); fail("Stale revision overwrote"); }
      catch (PasswordVaultStore.RevisionConflict expected) {}
      try { vault.commitEntry("missing", 0, "Lost", "revision-user", Arrays.asList("https://revision.test"), "must-not-recreate"); fail("Missing record recreated"); }
      catch (PasswordVaultStore.RevisionConflict expected) {}
      assertArrayEquals(current, Files.readAllBytes(new File(root, "vault.enc").toPath()));
      try { vault.removeExisting(revised, 2L); fail("Stale remove deleted the replacement"); }
      catch (PasswordVaultStore.RevisionConflict expected) {}
      try { vault.useRecord(revised, 2L, value -> { fail("Stale action received a secret"); return null; }); fail("Stale action accepted"); }
      catch (PasswordVaultStore.RevisionConflict expected) {}
      assertArrayEquals(current, Files.readAllBytes(new File(root, "vault.enc").toPath()));
      assertEquals(secret, vault.useRecord(revised, 3L, value -> value.getString("password")));
      assertEquals(secret, vault.useRecord(revised, null, value -> value.getString("password")));
      vault.removeExisting(revised, 3L);
      try { vault.useRecord(revised, 3L, value -> null); fail("Removed record accepted"); }
      catch (PasswordVaultStore.RevisionConflict expected) {}
      // A record without a stored revision starts at revision 0, and save() advances it too.
      String unrevised = vault.save(null, "https://unrevised.test", "unrevised-user", "synthetic-unrevised");
      assertEquals(1, vault.get(unrevised).getLong("revision"));
      vault.save(unrevised, "https://unrevised.test", "unrevised-user", "synthetic-unrevised-2");
      assertEquals(2, vault.get(unrevised).getLong("revision"));
      // Destroy takes a readable vault and its key, reports nothing left, and can repeat.
      assertFalse(vault.unrecoverable());
      vault.destroy();
      assertFalse(keys.containsAlias(alias));
      assertFalse(new File(root, "vault.enc").exists());
      assertFalse(new File(root, "vault.enc.bak").exists());
      vault.destroy();
      assertEquals(0, vault.entries().length());
      vault.saveEntry(null, "After destroy", "fixture-user", Arrays.asList("https://example.test"), secret);
      assertEquals(1, new PasswordVaultStore(root, alias, aad, (PasswordVaultStore.KeyPolicy) null).entries().length());
    } finally {
      File[] files = root.listFiles(); if (files != null) for (File file : files) file.delete(); root.delete();
      if (keys.containsAlias(alias)) keys.deleteEntry(alias);
    }
  }

  @Test public void resetUnrecoverableDeviceUnlockedVaultRemovesMarkerAndAllowsFreshSave() throws Exception {
    android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    android.app.KeyguardManager guard = context.getSystemService(android.app.KeyguardManager.class);
    org.junit.Assume.assumeFalse("Run on an unlocked fixture with no PIN", guard.isDeviceSecure());
    File root = new File(context.getNoBackupFilesDir(), "password-reset-marker-" + UUID.randomUUID());
    String alias = "eliza.password-reset-marker." + UUID.randomUUID();
    byte[] aad = "fixture-host/passwords/reset-marker".getBytes(StandardCharsets.UTF_8);
    String secret = "synthetic-reset-marker-7Q";
    PasswordVaultStore vault = new PasswordVaultStore(root, alias, aad, PasswordVaultStore.KeyPolicy.deviceUnlocked(context));
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null);
    try {
      vault.saveEntry(null, "Fixture", "fixture-user", Arrays.asList("https://fixture.example.test"), secret);
      File marker = new File(root, "vault.device-unlocked-v1");
      assertTrue(new File(root, "vault.enc").exists());
      assertTrue(marker.exists());
      keys.deleteEntry(alias);
      assertTrue(vault.unrecoverable());
      vault.resetUnrecoverable();
      assertFalse(new File(root, "vault.enc").exists());
      assertFalse(new File(root, "vault.enc.bak").exists());
      assertFalse(marker.exists());
      assertFalse(new File(root, "vault.device-unlocked-v1.bak").exists());
      assertFalse(vault.unrecoverable());
      vault.saveEntry(null, "Fresh", "fixture-user", Arrays.asList("https://fixture.example.test"), secret);
      assertEquals(1, vault.entries().length());
      assertTrue(marker.exists());
    } finally { vault.destroy(); }
  }
}
