package ai.eliza.voice;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public class SpeechStreamBridgeExplicitNullTest {
  @Test
  public void explicitNullMintedTokenReadsAsEmpty() throws Exception {
    assertEquals("", SpeechStreamBridgePlugin.mintedToken(new JSONObject("{\"token\":null}")));
    assertEquals("", SpeechStreamBridgePlugin.mintedToken(new JSONObject("{}")));
    assertEquals("tok-1", SpeechStreamBridgePlugin.mintedToken(new JSONObject("{\"token\":\"tok-1\"}")));
  }
}
