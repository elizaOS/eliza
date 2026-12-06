// spec/os/android/media/videoPlayback.md, "Story: Play a video only for the page I granted"; spec/os/android/media/videoPlayback.md, "Story: Seek within the granted video"
package ai.eliza.plugins.media;

import android.app.KeyguardManager;
import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.UserManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;

public final class VideoPlaybackJourney {
  private static int checks;

  private static void equal(Object actual, Object expected) {
    checks++;
    if (!Objects.equals(actual, expected))
      throw new AssertionError("Check " + checks + ": " + actual + " != " + expected);
  }

  private static void check(boolean condition) {
    checks++;
    if (!condition) throw new AssertionError("Check " + checks);
  }

  private static WebResourceRequest req(String url, boolean mainFrame, String method, Map<String, String> headers) {
    return new WebResourceRequest() {
      @Override public Uri getUrl() { return Uri.parse(url); }
      @Override public boolean isForMainFrame() { return mainFrame; }
      @Override public String getMethod() { return method; }
      @Override public Map<String, String> getRequestHeaders() { return headers; }
    };
  }

  public static void main(String[] args) throws Exception {
    File temp = Files.createTempFile("video-playback-", ".mp4").toFile();
    temp.deleteOnExit();
    byte[] payload = new byte[128];
    for (int i = 0; i < payload.length; i++) payload[i] = (byte) i;
    Files.write(temp.toPath(), payload);

    Uri ownedUri = Uri.parse("content://media/external/video/media/1");
    Uri libraryUri = Uri.parse("content://media/external/video/media/2");
    KeyguardManager keyguard = new KeyguardManager();
    UserManager users = new UserManager();
    ContentResolver resolver = new ContentResolver() {
      @Override
      public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return new Cursor() {
          @Override public boolean moveToFirst() { return ownedUri.equals(uri); }
          @Override public void close() {}
        };
      }
      @Override
      public ParcelFileDescriptor openFileDescriptor(Uri uri, String mode) {
        return new ParcelFileDescriptor(temp);
      }
    };
    Context context = new Context("ai.eliza.test", resolver, keyguard, users);
    Bridge bridge = new Bridge("https://app.local", context);
    OwnedVideoPlayback playback = new OwnedVideoPlayback(bridge);
    WebView view = new WebView();

    equal(playback.shouldInterceptRequest(view, req("https://app.local/other.mp4", false, "GET", Map.of())), null);
    String url = playback.authorize(ownedUri);
    check(url.startsWith("https://app.local/_owned_video/") && url.endsWith(".mp4"));
    equal(playback.shouldInterceptRequest(view, req(url.replace("app.local", "evil.test"), false, "GET", Map.of())).getStatusCode(), 403);
    equal(playback.shouldInterceptRequest(view, req(url, true, "GET", Map.of())).getStatusCode(), 403);
    equal(playback.shouldInterceptRequest(view, req(url, false, "POST", Map.of())).getStatusCode(), 405);
    equal(playback.shouldInterceptRequest(view, req("https://app.local/_owned_video/missing.mp4", false, "GET", Map.of())).getStatusCode(), 404);

    WebResourceResponse whole = playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of()));
    equal(whole.getStatusCode(), 200);
    equal(whole.getResponseHeaders().get("Cache-Control"), "no-store");
    equal(whole.getResponseHeaders().get("Accept-Ranges"), "bytes");
    equal(whole.getResponseHeaders().get("X-Content-Type-Options"), "nosniff");
    try (InputStream body = whole.getData()) {
      equal(body.readAllBytes().length, 128);
    }

    WebResourceResponse head = playback.shouldInterceptRequest(view, req(url, false, "HEAD", Map.of("Range", "bytes=8-23")));
    equal(head.getStatusCode(), 206);
    equal(head.getResponseHeaders().get("Content-Range"), "bytes 8-23/128");
    try (InputStream body = head.getData()) {
      equal(body.readAllBytes().length, 0);
    }

    WebResourceResponse closed = playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=8-23")));
    equal(closed.getStatusCode(), 206);
    equal(closed.getResponseHeaders().get("Content-Range"), "bytes 8-23/128");
    try (InputStream body = closed.getData()) {
      equal(body.skip(8), 8L);
      byte[] slice = body.readAllBytes();
      equal(slice.length, 16);
      equal(slice[0], (byte) 8);
      equal(slice[15], (byte) 23);
    }

    WebResourceResponse suffix = playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=-10")));
    equal(suffix.getStatusCode(), 206);
    equal(suffix.getResponseHeaders().get("Content-Range"), "bytes 118-127/128");
    suffix.getData().close();

    equal(playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=-0"))).getStatusCode(), 416);
    equal(playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=24-23"))).getStatusCode(), 416);
    equal(playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=128-"))).getStatusCode(), 416);
    equal(playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of("Range", "bytes=0-1,2-3"))).getStatusCode(), 416);

    String libraryUrl = playback.authorize(libraryUri, () -> {});
    WebResourceResponse libStream = playback.shouldInterceptRequest(view, req(libraryUrl, false, "GET", Map.of()));
    equal(libStream.getStatusCode(), 200);
    keyguard.locked = true;
    boolean lockedRejected = false;
    try (InputStream body = libStream.getData()) {
      body.read();
    } catch (IOException expected) {
      lockedRejected = true;
    }
    check(lockedRejected);
    keyguard.locked = false;

    WebResourceResponse revocable = playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of()));
    playback.revoke(ownedUri);
    boolean revokedRejected = false;
    try (InputStream body = revocable.getData()) {
      body.read();
    } catch (IOException expected) {
      revokedRejected = true;
    }
    check(revokedRejected);
    equal(playback.shouldInterceptRequest(view, req(url, false, "GET", Map.of())).getStatusCode(), 404);

    List<String> issued = new ArrayList<>();
    for (int i = 0; i < 33; i++) issued.add(playback.authorize(ownedUri));
    equal(playback.shouldInterceptRequest(view, req(issued.get(0), false, "GET", Map.of())).getStatusCode(), 404);
    WebResourceResponse newest = playback.shouldInterceptRequest(view, req(issued.get(32), false, "GET", Map.of()));
    equal(newest.getStatusCode(), 200);
    newest.getData().close();
    playback.clear();
    equal(playback.shouldInterceptRequest(view, req(issued.get(32), false, "GET", Map.of())).getStatusCode(), 404);

    System.out.println(checks + " video playback checks passed");
  }
}
