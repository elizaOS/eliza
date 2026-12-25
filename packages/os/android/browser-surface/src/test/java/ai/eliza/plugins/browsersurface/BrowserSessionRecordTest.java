package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;

public class BrowserSessionRecordTest {
    @Test public void aTabRowWithAnExplicitNullIdIsDroppedNotKeptAsNull() throws Exception {
        JSONObject saved = BrowserSessionRecord.normalize(new JSONObject(
            "{\"history\":[],\"tabs\":[{\"id\":null,\"url\":\"https://a.example/\",\"title\":\"A\"}],\"cur\":null}"));
        assertEquals(0, saved.getJSONArray("tabs").length());
        assertEquals("", saved.getString("cur"));
    }

    @Test public void anExplicitNullTitleReadsAsEmptyAndNullCurSelectsNothing() throws Exception {
        JSONObject saved = BrowserSessionRecord.normalize(new JSONObject(
            "{\"history\":[null,\"https://a.example/\"],"
            + "\"tabs\":[{\"id\":\"null\",\"url\":\"https://a.example/\",\"title\":null}],\"cur\":null}"));
        assertEquals(1, saved.getJSONArray("tabs").length());
        assertEquals("", saved.getJSONArray("tabs").getJSONObject(0).getString("title"));
        assertEquals("", saved.getString("cur"));
        assertEquals(1, saved.getJSONArray("history").length());
    }

    @Test public void aValidRowIsKeptUnchanged() throws Exception {
        JSONObject saved = BrowserSessionRecord.normalize(new JSONObject(
            "{\"history\":[\"https://a.example/\"],"
            + "\"tabs\":[{\"id\":\"tab1\",\"url\":\"https://a.example/\",\"title\":\"A\"}],\"cur\":\"tab1\"}"));
        assertEquals("tab1", saved.getJSONArray("tabs").getJSONObject(0).getString("id"));
        assertEquals("A", saved.getJSONArray("tabs").getJSONObject(0).getString("title"));
        assertEquals("tab1", saved.getString("cur"));
    }
}
