// spec/os/launcherUpdate/index.md, "Of a complete manifest, the launcher keeps only the well-formed launcher release signed by the phone's own signing root"
package ai.eliza.os.launcherupdate;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import java.nio.charset.StandardCharsets;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;

/** Reads channel manifests through the coordinator's own offer selection, as the background and Settings installs do. */
@RunWith(RobolectricTestRunner.class)
public final class LauncherUpdateManifestTest {
  private static final String SIGNER = "b89e0e36e36e753e9e951ceaa63bae853fab76935df7a4153bcfc2ccebc7d3d7";
  private static final String OTHER_SIGNER = "1111111111111111111111111111111111111111111111111111111111111111";
  private static final String APK = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  private static final String OTHER_APK = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

  private static LauncherUpdateCoordinator coordinator;

  @Before public void configure() {
    coordinator = LauncherUpdateCoordinator.configure(RuntimeEnvironment.getApplication(),
      LauncherUpdateConfig.builder("https://updates.example/channel.json").allowedHosts(List.of("updates.example")).build());
  }

  private static JSONObject release(String variant, String signer, long versionCode, String sha256) throws Exception {
    return new JSONObject().put("schema", "eliza-update/v1").put("variant", variant).put("signerSha256", signer)
      .put("versionCode", versionCode).put("versionName", versionCode + ".0")
      .put("apkUrl", "https://updates.example/" + variant + "-" + versionCode + ".apk")
      .put("sha256", sha256).put("sizeBytes", 4096);
  }

  private static byte[] index(JSONObject... releases) throws Exception {
    JSONArray rows = new JSONArray();
    for (JSONObject row : releases) rows.put(row);
    return new JSONObject().put("schema", "eliza-update/index-v1").put("releases", rows).toString().getBytes(StandardCharsets.UTF_8);
  }

  @Test public void anIndexThatAlsoListsAnotherVariantStillOffersThisPhonesLauncher() throws Exception {
    LauncherUpdateCoordinator.ParsedOffer offer = coordinator.parseOfferForDevice(
      index(release("agent", SIGNER, 7, OTHER_APK), release("launcher", SIGNER, 2, APK)), SIGNER);
    assertNotNull("a complete index keeps the launcher release whatever other variants it lists", offer);
    assertEquals(2, offer.versionCode());
    assertEquals(APK, offer.sha256());
    assertEquals("https://updates.example/launcher-2.apk", offer.apkUrl());
  }

  @Test public void anotherVariantIsNeverTheOffer() throws Exception {
    assertNull(coordinator.parseOfferForDevice(index(release("agent", SIGNER, 7, OTHER_APK)), SIGNER));
    assertNull(coordinator.parseOfferForDevice(
      index(release("agent", SIGNER, 7, OTHER_APK), release("launcher", OTHER_SIGNER, 2, APK)), SIGNER));
  }

  @Test public void anIndexThatNamesOneVariantAndSignerTwiceIsNotComplete() throws Exception {
    assertNull(coordinator.parseOfferForDevice(
      index(release("launcher", SIGNER, 2, APK), release("launcher", SIGNER, 3, OTHER_APK)), SIGNER));
    assertNull(coordinator.parseOfferForDevice(
      index(release("launcher", SIGNER, 2, APK), release("agent", SIGNER, 3, OTHER_APK), release("agent", SIGNER, 4, OTHER_APK)), SIGNER));
  }
}
