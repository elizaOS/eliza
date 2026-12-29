package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

@RunWith(RobolectricTestRunner.class)
public class NoticeDeliveryExplicitNullTest {
  private NoticeDelivery delivery(Map<String, String> slots) {
    NoticeDelivery.Storage storage = new NoticeDelivery.Storage() {
      public String read(String slot) { return slots.get(slot); }
      public void write(String slot, String value) { slots.put(slot, value); }
    };
    NoticeDelivery.Poster poster = new NoticeDelivery.Poster() {
      public boolean allowed() { return true; }
      public void post(String id, String title, String body) {}
      public boolean matches(String id, String title, String body) { return false; }
    };
    return new NoticeDelivery(
        new NoticeDelivery.Config("notices", "approvals", "Title", "Body", 60_000), storage, poster);
  }

  @Test
  public void explicitNullApprovalStatusRechecksAsUnknown() throws Exception {
    String id = "approval-" + "a".repeat(64);
    Map<String, String> slots = new HashMap<>();
    slots.put("approvals", "{\"" + id + "\":{\"status\":null}}");
    assertEquals("unknown", delivery(slots).recheck(id));
  }

  @Test
  public void explicitNullResultStatusRechecksAsUnknown() throws Exception {
    Map<String, String> slots = new HashMap<>();
    slots.put("notices", "{\"n1\":{\"status\":null}}");
    assertEquals("unknown", delivery(slots).recheck("n1"));
  }

  @Test
  public void realStatusPassesThrough() throws Exception {
    Map<String, String> slots = new HashMap<>();
    slots.put("notices", "{\"n1\":{\"status\":\"failed\"}}");
    assertEquals("failed", delivery(slots).recheck("n1"));
  }
}
