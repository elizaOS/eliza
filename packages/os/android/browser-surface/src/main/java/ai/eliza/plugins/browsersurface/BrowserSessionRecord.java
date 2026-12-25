// spec/os/browser/tabHost/storage.md, "A saved session keeps the first valid row of each tab and address"; spec/os/browser/tabHost/storage.md, "A visit time is kept only for a kept history address, as a positive whole number of milliseconds"; spec/os/browser/tabHost/storage.md, "A native save can carry the exact normal tab membership in the same record"
package ai.eliza.plugins.browsersurface;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The persisted form of the normal-tab session: {@code history}, {@code tabs}, {@code cur} and,
 * when any is kept, {@code visitTimes} by history address. The rules for tabs and history stay in
 * {@link BrowserSessionPolicy}. Only org.json, no Android types: host-tested by javac.
 */
public final class BrowserSessionRecord {
  private static final double MAX_VISIT_MILLIS = 9_007_199_254_740_991d;
  private static final int MAX_NORMAL_TABS = 8;

  private BrowserSessionRecord() {}

  /** Canonical restorable form with optional visit times on the retained history URLs. */
  public static JSONObject normalize(JSONObject input) throws Exception {
    List<String> history = new ArrayList<>();
    List<BrowserSessionPolicy.Tab> tabs = new ArrayList<>();
    JSONArray rawHistory = input.optJSONArray("history"), rawTabs = input.optJSONArray("tabs");
    if (rawHistory != null)
      for (int i = 0; i < rawHistory.length(); i++) history.add(rawHistory.isNull(i) ? null : rawHistory.optString(i, null));
    if (rawTabs != null)
      for (int i = 0; i < rawTabs.length(); i++) {
        JSONObject tab = rawTabs.optJSONObject(i);
        if (tab == null) continue;
        tabs.add(new BrowserSessionPolicy.Tab(stringOrNull(tab, "id"), stringOrNull(tab, "url"),
            tab.isNull("title") ? "" : tab.optString("title", ""), tab.optBoolean("private", false)));
      }
    BrowserSessionPolicy.Snapshot saved =
        BrowserSessionPolicy.restore(tabs, history, input.isNull("cur") ? "" : input.optString("cur", ""));
    JSONArray rows = new JSONArray();
    for (BrowserSessionPolicy.Tab tab : saved.tabs)
      rows.put(new JSONObject().put("id", tab.id).put("url", tab.url).put("title", tab.title));
    JSONObject result = new JSONObject()
        .put("history", new JSONArray(saved.history))
        .put("tabs", rows)
        .put("cur", saved.current);
    if (input.has("normalTabs"))
      result.put("normalTabs", normalTabs(input.getJSONObject("normalTabs"), saved.tabs));
    JSONObject visitTimes = input.optJSONObject("visitTimes");
    if (visitTimes != null) {
      JSONObject retained = new JSONObject();
      for (String url : saved.history) {
        Object rawTime = visitTimes.opt(url);
        if (rawTime instanceof Number) {
          double time = ((Number) rawTime).doubleValue();
          if (time > 0 && time <= MAX_VISIT_MILLIS && time == Math.floor(time))
            retained.put(url, (long) time);
        }
      }
      if (retained.length() > 0) result.put("visitTimes", retained);
    }
    return result;
  }

  /** The string at key, or null when it is absent or an explicit JSON null (which org.json would otherwise read as the text "null"). */
  private static String stringOrNull(JSONObject input, String key) {
    return input.isNull(key) ? null : input.optString(key, null);
  }

  private static long tabNumber(Object input) {
    if (input instanceof Number number) {
      double value = number.doubleValue();
      if (value >= 0 && value < MAX_VISIT_MILLIS && value == Math.floor(value)) return (long) value;
    }
    throw new IllegalArgumentException("Invalid Browser tab number");
  }

  private static JSONObject normalTabs(JSONObject input, List<BrowserSessionPolicy.Tab> addressed) throws Exception {
    long issued = tabNumber(input.get("issued"));
    long chosen = tabNumber(input.get("chosen"));
    JSONArray raw = input.getJSONArray("members");
    if (raw.length() > MAX_NORMAL_TABS) throw new IllegalArgumentException("Too many normal Browser tabs");
    Set<Long> members = new LinkedHashSet<>();
    Set<String> ids = new LinkedHashSet<>();
    for (int i = 0; i < raw.length(); i++) {
      long tab = tabNumber(raw.get(i));
      if (tab == 0 || tab > issued || !members.add(tab)) throw new IllegalArgumentException("Invalid normal Browser tab membership");
      ids.add("tab" + tab);
    }
    if (!(members.isEmpty() ? chosen == 0 : members.contains(chosen)))
      throw new IllegalArgumentException("Invalid normal Browser tab selection");
    for (BrowserSessionPolicy.Tab tab : addressed) {
      if (!ids.contains(tab.id)) throw new IllegalArgumentException("Browser address belongs to an unlisted tab");
    }
    return new JSONObject().put("members", new JSONArray(members)).put("chosen", chosen).put("issued", issued);
  }
}
