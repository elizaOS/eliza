package ai.eliza.voice;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public final class VoiceBundleAssetsTest {
  @Test public void anExplicitNullEspeakDirIsNoDirNotADirNamedNull() throws Exception {
    assertEquals("", VoiceBundleAssets.espeakOf(new JSONObject("{\"espeakDir\":null}")));
    assertEquals("", VoiceBundleAssets.espeakOf(new JSONObject("{}")));
    assertEquals("tts/espeak-ng-data", VoiceBundleAssets.espeakOf(new JSONObject().put("espeakDir", "tts/espeak-ng-data")));
  }
}
