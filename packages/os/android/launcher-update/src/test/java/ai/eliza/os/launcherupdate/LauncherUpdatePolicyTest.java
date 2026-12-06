// spec/os/launcherUpdate/index.md, "Story: Read the update channel"; spec/os/launcherUpdate/index.md, "Story: Install an update"
package ai.eliza.os.launcherupdate;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.UUID;
import org.junit.Test;

public final class LauncherUpdatePolicyTest {
  private static final String SIGNER_A = "b89e0e36e36e753e9e951ceaa63bae853fab76935df7a4153bcfc2ccebc7d3d7";
  private static final String DIGEST_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  private static final String DIGEST_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

  @Test
  public void authoritySupportsOsPrivilegedDeviceOwnerAndStandardApk() {
    assertEquals(LauncherSelfUpdateAuthority.Mode.OS_PRIVILEGED,
      LauncherSelfUpdateAuthority.resolveMode(true, false, false));
    assertEquals(LauncherSelfUpdateAuthority.Mode.MANAGED_DEVICE_OWNER,
      LauncherSelfUpdateAuthority.resolveMode(false, true, false));
    assertEquals(LauncherSelfUpdateAuthority.Mode.STANDARD_APK,
      LauncherSelfUpdateAuthority.resolveMode(false, false, true));
    assertEquals(LauncherSelfUpdateAuthority.Mode.UNAUTHORIZED,
      LauncherSelfUpdateAuthority.resolveMode(false, false, false));

    assertTrue(LauncherSelfUpdateAuthority.mayRequest(36, true, false, false, false, 34));
    assertTrue(LauncherSelfUpdateAuthority.mayRequest(36, false, true, false, false, 34));
    assertTrue(LauncherSelfUpdateAuthority.mayRequest(36, false, false, true, true, 34));
    assertFalse(LauncherSelfUpdateAuthority.mayRequest(36, false, false, true, true, 33));
    assertFalse(LauncherSelfUpdateAuthority.mayRequest(36, false, false, true, false, 36));
    assertFalse(LauncherSelfUpdateAuthority.mayRequest(30, true, true, true, true, 36));
  }

  @Test
  public void uriValidationEnforcesHttpsAndHostAllowList() throws Exception {
    Set<String> hosts = Set.of("github.com", "release-assets.githubusercontent.com");
    assertNotNull(LauncherUpdatePolicy.requireUpdateUri("https://github.com/org/repo/releases/download/v1/app.apk", hosts, false));
    assertThrows(IOException.class, () ->
      LauncherUpdatePolicy.requireUpdateUri("http://github.com/org/repo/app.apk", hosts, false));
    assertThrows(IOException.class, () ->
      LauncherUpdatePolicy.requireUpdateUri("https://evil.example/app.apk", hosts, false));
    assertThrows(IOException.class, () ->
      LauncherUpdatePolicy.requireUpdateUri("https://user:pass@github.com/org/repo/app.apk", hosts, false));
    assertThrows(IOException.class, () ->
      LauncherUpdatePolicy.requireUpdateUri("http://127.0.0.1:8080/manifest.json", hosts, false));
    assertNotNull(LauncherUpdatePolicy.requireUpdateUri("http://127.0.0.1:8080/manifest.json", hosts, true));
    assertThrows(IOException.class, () ->
      LauncherUpdatePolicy.requireUpdateUri("http://192.168.1.5:8080/manifest.json", hosts, true));
  }

  @Test
  public void releaseManifestUrlIgnoresDebugOverrides() throws Exception {
    String prod = "https://github.com/org/repo/releases/download/app-stable/manifest.json";
    assertEquals(prod, LauncherUpdatePolicy.resolveManifestUrl(false, prod, "http://127.0.0.1:8080/x.json", Set.of("github.com"), true));
    assertEquals("http://127.0.0.1:8080/x.json",
      LauncherUpdatePolicy.resolveManifestUrl(true, prod, "http://127.0.0.1:8080/x.json", Set.of("github.com"), true));
  }

  @Test
  public void backgroundAdmissionAndQuarantineMatchSpec() throws Exception {
    LauncherUpdatePolicy.BackgroundEnv quiet = new LauncherUpdatePolicy.BackgroundEnv(true, true, true, true, true, false, false, true);
    assertTrue(LauncherUpdatePolicy.backgroundAdmitted(quiet));
    assertFalse(LauncherUpdatePolicy.backgroundAdmitted(new LauncherUpdatePolicy.BackgroundEnv(true, true, true, false, true, false, false, true)));
    assertFalse(LauncherUpdatePolicy.backgroundAdmitted(new LauncherUpdatePolicy.BackgroundEnv(true, true, true, true, true, false, true, true)));
    assertFalse(LauncherUpdatePolicy.backgroundAdmitted(new LauncherUpdatePolicy.BackgroundEnv(true, true, true, true, true, false, false, false)));

    Path temp = Files.createTempDirectory("launcher-quarantine-test-");
    try {
      LauncherUpdatePolicy.FailureQuarantine q = new LauncherUpdatePolicy.FailureQuarantine(temp.resolve("failures.json"));
      assertFalse(q.isQuarantined(42, DIGEST_A));
      assertEquals(1, q.recordFailure(42, DIGEST_A));
      assertEquals(2, q.recordFailure(42, DIGEST_A));
      assertFalse(q.isQuarantined(42, DIGEST_A));
      assertEquals(3, q.recordFailure(42, DIGEST_A));
      assertTrue(q.isQuarantined(42, DIGEST_A));
      assertFalse(q.isQuarantined(43, DIGEST_A));
      assertFalse(q.isQuarantined(42, DIGEST_B));
      q.clear();
      assertFalse(q.isQuarantined(42, DIGEST_A));
    } finally {
      Files.walk(temp).sorted((a, b) -> b.compareTo(a)).forEach(p -> { try { Files.deleteIfExists(p); } catch (IOException ignored) {} });
    }
  }

  @Test
  public void runtimeUpdatePausePreventsDowngradeAndReconciles() throws Exception {
    Path temp = Files.createTempDirectory("runtime-pause-test-");
    try {
      RuntimeUpdatePause pause = new RuntimeUpdatePause(temp);
      String id = UUID.randomUUID().toString();
      assertThrows(IllegalArgumentException.class, () ->
        new RuntimeUpdatePause.Record(id, 1, 1, 10, DIGEST_A, 10, DIGEST_B, SIGNER_A, false));
      RuntimeUpdatePause.Record record = new RuntimeUpdatePause.Record(id, 7, 2, 10, DIGEST_A, 11, DIGEST_B, SIGNER_A, false);
      pause.acquire(record);
      assertNotNull(pause.read());
      pause.committing(id);
      assertTrue(pause.read().committing);
      assertFalse(pause.reconcile(id, 10, DIGEST_A, 10, DIGEST_A, RuntimeUpdatePause.Session.PENDING, false));
      assertTrue(pause.reconcile(id, 11, DIGEST_B, 11, DIGEST_B, RuntimeUpdatePause.Session.ABSENT, false));
      assertNull(pause.read());
    } finally {
      Files.walk(temp).sorted((a, b) -> b.compareTo(a)).forEach(p -> { try { Files.deleteIfExists(p); } catch (IOException ignored) {} });
    }
  }
}
