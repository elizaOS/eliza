package ai.eliza.plugins.browsersurface;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Log;
import android.webkit.URLUtil;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.annotation.RequiresApi;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Browser downloads for a host with persistent and private WebView profiles, always after an
 * explicit native review.
 *
 * <p>HTTPS files without a sign-in go to the OS DownloadManager. A file that uses the requesting
 * tab's own profile cookie (exact same origin as its committed page, read at confirmation while
 * that tab is still open), and any same-origin file of a private tab, is fetched by the host
 * instead: DownloadManager would replay a Cookie header to every redirect target, keep it in
 * Android's download database after the tab, even a private one, is gone, and keep running after a
 * private tab closes. No bearer tokens, referer or form bodies are copied. {@code blob:} and
 * {@code data:} links are captured into a host-owned cache file ({@code blob:} through {@link
 * BrowserBlobCapture}) and copied to Downloads only after review. Private-tab entries are never
 * written to the persisted list ({@link BrowserDownloadPolicy.History}). Completion always comes
 * from the provider's actual row.
 *
 * <p>A review is bound to the requesting tab: the host's {@code current} check runs again at
 * confirmation, and {@link #cancelReview} dismisses it when that tab navigates or closes.
 */
@RequiresApi(Build.VERSION_CODES.Q)
public final class BrowserDownloads {
  public static final int MAX_REDIRECTS = 10;

  /** Host storage identity and loopback policy. */
  public static final class Config {
    /** SharedPreferences file for the persisted list; keep a deployed name to retain history. */
    public final String preferences;
    /** Development-only: also allow http downloads from 127.0.0.1 and localhost. */
    public final boolean allowLoopback;

    public Config(String preferences, boolean allowLoopback) {
      if (preferences == null || preferences.isEmpty())
        throw new IllegalArgumentException("preferences");
      this.preferences = preferences;
      this.allowLoopback = allowLoopback;
    }
  }

  /** The requesting tab, captured by the host at download start. */
  public static final class Source {
    final String tab, pageOrigin;
    final boolean priv;
    final Supplier<String> cookies;
    final String userAgent;

    /**
     * @param tab the requesting tab's id; required for a private tab, whose entries are forgotten
     *     when that tab closes.
     * @param cookies reads the tab's own profile cookie for the download address at confirmation;
     *     returns null once the tab is closed.
     */
    public Source(String tab, boolean priv, String pageOrigin, Supplier<String> cookies, String userAgent) {
      // Checked here, in the host's call, rather than when a finished file is listed.
      if (priv && (tab == null || tab.isEmpty()))
        throw new IllegalArgumentException("a private download source needs its tab");
      this.tab = tab;
      this.priv = priv;
      this.pageOrigin = pageOrigin;
      this.cookies = cookies;
      this.userAgent = userAgent;
    }
  }

  private final Context context;
  private final Config config;
  private final DownloadManager manager;
  private final SharedPreferences preferences;
  private final Handler handler = new Handler(Looper.getMainLooper());
  private final ExecutorService io = Executors.newSingleThreadExecutor();
  /** Signed-in downloads fetched by the host, one at a time; progress and cancellation by entry id. */
  private final ExecutorService network = Executors.newSingleThreadExecutor();
  /** Reads the open list's DownloadManager and MediaStore rows off the main thread. */
  private final ExecutorService statusReader = Executors.newSingleThreadExecutor();
  private final Map<Long, Long> received = new ConcurrentHashMap<>();
  private enum TransferState { FETCHING, CANCELLED, PUBLISHING }
  private final ConcurrentMap<Long, TransferState> transfers = new ConcurrentHashMap<>();
  private AlertDialog pending, listing, notice;
  private String pendingTab;
  /** Requests each tab had dropped or refused since its last main-frame navigation. */
  private final Map<String, Integer> refusals = new HashMap<>();
  /** After this many dropped or refused requests a tab's downloads are ignored until it navigates. */
  static final int MAX_REFUSALS = 3;
  private Runnable update;
  /** Positive ids are DownloadManager IDs; negative ids are files the host saved to MediaStore. */
  private static final String TAG = "BrowserDownloads";
  private static final Pattern CONTROL = Pattern.compile("[\\x00-\\x1f\\x7f]");
  private final BrowserDownloadPolicy.History history = new BrowserDownloadPolicy.History();
  private long localSequence;
  /** Set by destroy(): the activity is gone, so no dialog may be shown and no worker accepts work. */
  private volatile boolean closed;
  /** The saved download list could not be read; see {@link #historyUnreadable()}. */
  private final boolean historyUnreadable;

  public BrowserDownloads(Context context, Config config) {
    this.context = context;
    this.config = config;
    manager = context.getSystemService(DownloadManager.class);
    preferences = context.getSharedPreferences(config.preferences, Context.MODE_PRIVATE);
    List<BrowserDownloadPolicy.Entry> saved = new ArrayList<>();
    boolean unreadable = false;
    try {
      JSONArray records = new JSONArray(preferences.getString("owned", "[]"));
      for (int i = 0; i < records.length(); i++) {
        JSONObject item = records.getJSONObject(i);
        long id = item.getLong("id");
        if (id < localSequence)
          localSequence = id;
        // Drop any private or running row from the persisted store.
        if (id == 0 || item.optBoolean("private", false) || item.optBoolean("running", false))
          continue;
        saved.add(new BrowserDownloadPolicy.Entry(id, item.optString("name"), item.optString("origin"),
            false, null, item.has("uri") ? item.optString("uri") : null, false,
            item.optBoolean("failed", false)));
      }
    } catch (Exception corrupt) {
      // No outside IDs are queried. A corrupt store is reported rather than shown as an empty
      // history; the unreadable record is kept aside so the next persist() does not erase it.
      unreadable = true;
      saved.clear();
      Log.w(TAG, "Saved download history is unreadable; starting with an empty list", corrupt);
      preferences.edit()
          .putString("owned_unreadable", preferences.getString("owned", ""))
          .apply();
    }
    historyUnreadable = unreadable;
    history.restore(saved);
  }

  /**
   * True when the saved download list could not be read at construction. The host should tell the
   * user that earlier downloads are not listed (the files themselves are untouched).
   */
  public boolean historyUnreadable() {
    return historyUnreadable;
  }

  /** Persist only finished normal-tab entries. Private-tab entries live in memory until their tab closes. */
  private void persist() {
    JSONArray records = new JSONArray();
    try {
      for (BrowserDownloadPolicy.Entry entry : history.persistable()) {
        JSONObject item = new JSONObject().put("id", entry.id).put("name", entry.name).put("origin", entry.origin);
        if (entry.uri != null)
          item.put("uri", entry.uri);
        if (entry.failed)
          item.put("failed", true);
        records.put(item);
      }
    } catch (Exception unavailable) {
      return;
    }
    preferences.edit().putString("owned", records.toString()).apply();
  }

  public static String safeName(String raw, String disposition, String mime) {
    return BrowserDownloadPolicy.sanitizeName(
        URLUtil.guessFileName(raw, disposition, BrowserDownloadPolicy.mimeEssence(mime)));
  }

  public static boolean validMime(String mime) {
    return BrowserDownloadPolicy.validMime(mime);
  }

  private static String size(long bytes) {
    return bytes < 0 ? "Size unknown" : bytes + " bytes";
  }

  private boolean loopbackAllowed(Uri uri) {
    return config.allowLoopback && "http".equals(uri.getScheme())
        && ("127.0.0.1".equals(uri.getHost()) || "localhost".equals(uri.getHost()));
  }

  private boolean allowed(Uri uri) {
    if (uri.getHost() == null || uri.getUserInfo() != null)
      return false;
    return "https".equalsIgnoreCase(uri.getScheme()) || loopbackAllowed(uri);
  }

  /** A bounded address with no control characters: the shape every download address must have. */
  private static boolean plainAddress(String raw) {
    return raw != null && raw.length() <= 8192 && !CONTROL.matcher(raw).find();
  }

  /** A download address this instance may fetch: plain, absolute and allowed ({@link #allowed}). */
  private boolean fetchable(String raw) {
    return plainAddress(raw) && allowed(Uri.parse(raw));
  }

  /** Runs download work on a worker that destroy() stops; dropped work runs its cleanup instead. */
  private void work(ExecutorService worker, Runnable task, Runnable dropped) {
    try {
      worker.execute(task);
    } catch (RejectedExecutionException stopped) {
      dropped.run();
    }
  }

  /** Shows one notice at a time; a later notice replaces the text of one still open. */
  private void message(String text) {
    if (closed)
      return;
    if (notice != null && notice.isShowing()) {
      notice.setMessage(text);
      return;
    }
    AlertDialog shown = new AlertDialog.Builder(context).setTitle("Download").setMessage(text)
        .setPositiveButton("Close", null).create();
    shown.setOnDismissListener(dialog -> {
      if (notice == shown)
        notice = null;
    });
    notice = shown;
    shown.show();
  }

  /** Whether {@code source}'s tab has had too many requests dropped or refused to be heard now. */
  private boolean ignored(Source source) {
    return ignoring(source.tab);
  }

  /** Whether downloads of {@code tab} are ignored now; the host skips preparing a blob: file then. */
  public boolean ignoring(String tab) {
    return closed || refusals.getOrDefault(tab, 0) >= MAX_REFUSALS;
  }

  /** A request from {@code source} was dropped or refused; returns false for the caller. */
  private boolean refuse(Source source, String text) {
    refusals.merge(source.tab, 1, Integer::sum);
    if (text != null)
      message(text);
    return false;
  }

  private static String privateNote(boolean priv) {
    return priv ? "\n\nPrivate tab: the file stays in Downloads after you close this tab, but it is not kept in the browser's download list."
                : "";
  }

  /**
   * Whether a review may open now. A request made while a review is open is dropped without a
   * dialog, so a page that repeats download requests cannot stack dialogs; after {@link
   * #MAX_REFUSALS} dropped or refused requests its tab is ignored until it navigates. No user
   * gesture is required: a server download after a form submit has none.
   */
  private boolean reviewable(Source source) {
    if (ignored(source))
      return false;
    if (pending != null)
      return refuse(source, null);
    if (!history.hasRoom(this::osActive))
      return refuse(source, BrowserDownloadPolicy.History.MAX_ENTRIES + " downloads are in progress. Wait for one to finish or cancel one in Downloads.");
    return true;
  }

  private void review(String tab, String title, String details, Runnable confirm) {
    if (closed)
      return;
    pendingTab = tab;
    pending = new AlertDialog.Builder(context).setTitle(title).setMessage(details).setNegativeButton("Cancel", null)
                  .setPositiveButton("Download", (dialog, which) -> confirm.run()).create();
    AlertDialog review = pending;
    review.setOnDismissListener(dialog -> {
      if (pending == review) {
        pending = null;
        pendingTab = null;
      }
    });
    review.show();
  }

  /** The requesting tab's own profile cookie for the download address, or null once it closed. */
  private static String cookie(Source source) {
    return source.cookies == null ? null : source.cookies.get();
  }

  private static BrowserDownloadPolicy.Entry entry(long id, String name, String origin, Source source) {
    return new BrowserDownloadPolicy.Entry(id, name, origin, source.priv, source.priv ? source.tab : null);
  }

  /** Review a WebView download request of {@code source}'s committed page. */
  public void request(Source source, String raw, String disposition, String mime, long length, BooleanSupplier current) {
    if (ignored(source))
      return;
    if (raw != null && raw.regionMatches(true, 0, "data:", 0, 5)) {
      requestData(source, raw, disposition, mime, current);
      return;
    }
    Uri uri;
    try {
      uri = Uri.parse(raw);
      if (!fetchable(raw))
        throw new IllegalArgumentException();
    } catch (Exception invalid) {
      refuse(source, "Only HTTPS file downloads are supported.");
      return;
    }
    if (manager == null) {
      refuse(source, "Android downloads are unavailable.");
      return;
    }
    if (!reviewable(source))
      return;
    String name = safeName(raw, disposition, mime);
    String origin = BrowserWebOrigin.of(raw);
    boolean sameOrigin = BrowserDownloadPolicy.cookieAllowed(raw, source.pageOrigin, true);
    // Signed in only when the tab holds a usable cookie for this address now, not by origin alone.
    boolean signedIn = sameOrigin && BrowserDownloadPolicy.cookieHeaderAcceptable(cookie(source));
    // A private tab's same-origin file is fetched by the host, so closing the tab stops it.
    boolean hostFetch = signedIn || (sameOrigin && source.priv);
    String details = "From: " + origin + "\nFile: " + name + "\nAdvertised size: "
        + (length < 0 ? "unknown" : size(length) + " (may differ)")
        + (signedIn ? "\n\nUses your sign-in for this site." : "\n\nWebsite sign-in is not shared with other sites.")
        + privateNote(source.priv)
        + (hostFetch && source.priv ? " Closing this tab before the download finishes cancels it." : "");
    review(source.tab, "Download file?", details, () -> {
      if (!current.getAsBoolean()) {
        message("The source page changed. Start the download again.");
        return;
      }
      try {
        String destination = UUID.randomUUID().toString().substring(0, 8) + "-" + name;
        DownloadManager.Request request = new DownloadManager.Request(uri).setTitle(name).setDescription(origin)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, destination)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        String essence = BrowserDownloadPolicy.mimeEssence(mime);
        if (essence != null)
          request.setMimeType(essence);
        if (source.userAgent != null && !source.userAgent.isEmpty() && source.userAgent.length() < 1024)
          request.addRequestHeader("User-Agent", source.userAgent);
        // Read again now, from the still-open requesting tab's own profile. A closed tab supplies nothing.
        if (hostFetch) {
          String cookie = cookie(source);
          fetchSignedIn(raw, name, mime, origin, source,
              BrowserDownloadPolicy.cookieHeaderAcceptable(cookie) ? cookie : null);
          show();
          return;
        }
        // No sign-in: DownloadManager never receives a Cookie header.
        long id = manager.enqueue(request);
        if (!history.add(entry(id, name, origin, source), this::osActive)) {
          message("Download started. It is not shown in this list.");
          return;
        }
        persist();
        show();
      } catch (Exception error) {
        message("The download could not be queued. Check Android storage and try again.");
      }
    });
  }

  /**
   * Saves a file the host already confirmed with the person in its own interface, so nothing is
   * reviewed or listed here. An https file is fetched in-app like a signed-in download (the page's
   * cookie only on hops to its exact origin); a {@code data:} file is decoded natively. Either is
   * published to Downloads. {@code done} gets the saved row, or null when nothing was saved, on the
   * main thread. The address is never logged. Call only for a {@link #savable} address.
   *
   * <p>Returns a handle that stops the save before it is published: the owner runs it when the
   * surface closes or its sign-ins are purged, so the cookie is never sent again and no file
   * lands where the host can no longer hear about it. A stopped save reports null.
   */
  public Runnable save(Source source, String raw, String name, String mime, Consumer<Uri> done) {
    if (!savable(raw))
      throw new IllegalArgumentException("Unsupported download address");
    String cookie = BrowserDownloadPolicy.cookieAllowed(raw, source.pageOrigin, true) ? cookie(source) : null;
    String header = BrowserDownloadPolicy.cookieHeaderAcceptable(cookie) ? cookie : null;
    long id = --localSequence;
    transfers.put(id, TransferState.FETCHING);
    work(network, () -> {
      Uri saved = null;
      try {
        if (raw.regionMatches(true, 0, "data:", 0, 5))
          saved = publish(new ByteArrayInputStream(BrowserDownloadPolicy.decodeData(raw)), name, mime, id);
        else
          saved = fetch(id, raw, source.pageOrigin, header, source.userAgent, name, mime);
      } catch (Exception failed) {
        // error-policy:J1 The host hears that the save failed or stopped; the address stays out of logs.
      }
      Uri result = saved;
      handler.post(() -> {
        transfers.remove(id);
        received.remove(id);
        done.accept(result);
      });
    }, () -> {
      transfers.remove(id);
      done.accept(null);
    });
    return () -> cancelTransfer(id);
  }

  public boolean savable(String raw) {
    if (raw != null && raw.regionMatches(true, 0, "data:", 0, 5))
      return BrowserDownloadPolicy.dataWithinCapture(raw);
    return plainAddress(raw) && fetchable(raw);
  }

  /** data: URLs carry their bytes inline; decode natively, never through page script. */
  private void requestData(Source source, String raw, String disposition, String mime, BooleanSupplier current) {
    byte[] bytes;
    try {
      bytes = BrowserDownloadPolicy.decodeData(raw);
    } catch (Exception invalid) {
      refuse(source, "This embedded file is invalid or larger than " + (BrowserDownloadPolicy.MAX_CAPTURE / 1048576) + " MB.");
      return;
    }
    String essence = BrowserDownloadPolicy.mimeEssence(mime);
    String type = essence != null ? essence : BrowserDownloadPolicy.dataMime(raw);
    File file;
    try {
      file = captureFile();
      try (OutputStream out = new FileOutputStream(file)) {
        out.write(bytes);
      }
    } catch (Exception unavailable) {
      message("The file could not be prepared. Check Android storage and try again.");
      return;
    }
    reviewCaptured(source, file, safeName("download", disposition, type), type, current);
  }

  private File captureFile() throws Exception {
    File directory = captureDirectory();
    if (!directory.isDirectory() && !directory.mkdirs())
      throw new IllegalStateException();
    return new File(directory, UUID.randomUUID().toString());
  }

  /** Review a host-owned captured file, then copy it to Downloads. The capture is deleted either way. */
  public void reviewCaptured(Source source, File file, String name, String mime, BooleanSupplier current) {
    if (!reviewable(source)) {
      file.delete();
      return;
    }
    String origin = source.pageOrigin == null ? "this page" : source.pageOrigin;
    String details = "From: " + origin + " (file created by the page)\nFile: " + name + "\nSize: "
        + size(file.length()) + privateNote(source.priv);
    boolean[] used = {false};
    review(source.tab, "Download file?", details, () -> {
      used[0] = true;
      if (!current.getAsBoolean()) {
        file.delete();
        message("The source page changed. Start the download again.");
        return;
      }
      work(io, () -> {
        Uri saved = null;
        String failure = null;
        try {
          saved = publish(file, name, mime);
        } catch (Refused unconfirmed) {
          failure = unconfirmed.getMessage();
        } catch (Exception error) {
          failure = "The file could not be saved to Downloads. Check Android storage and try again.";
        } finally {
          file.delete();
        }
        Uri result = saved;
        String error = failure;
        handler.post(() -> {
          if (result == null) {
            message(error);
            return;
          }
          // A full list retires its oldest finished row; only a list of 50 downloads still in
          // progress leaves the saved file unlisted.
          if (!history.add(entry(--localSequence, name, origin, source).finished(result.toString()), this::osActive)) {
            message("Saved to Downloads.");
            return;
          }
          persist();
          show();
        });
      }, file::delete);
    });
    AlertDialog review = pending;
    if (review != null)
      review.setOnDismissListener(dialog -> {
        if (pending == review) {
          pending = null;
          pendingTab = null;
        }
        if (!used[0])
          file.delete();
      });
  }

  /** Thrown by the fetch loop when the user cancelled or removed the entry. */
  private static final class Cancelled extends Exception {
    Cancelled() {
      super(null, null, false, false);
    }
  }

  /** A failure whose fixed message is shown to the user. */
  private static final class Refused extends Exception {
    Refused(String message) {
      super(message, null, false, false);
    }
  }

  /**
   * Fetch a signed-in file, or a private tab's same-origin file ({@code cookie} null), in-app, so
   * closing a private tab stops it. The cookie is sent on each hop only when that hop's URL has
   * exactly the page's origin; redirects are followed manually, only to allowed (HTTPS) addresses,
   * and the cookie is never stored. The entry is in memory while running and persisted on success
   * (normal tabs only). A fetch interrupted by process death leaves only Android's pending row,
   * which the system removes.
   */
  private void fetchSignedIn(String start, String name, String mime, String origin, Source source, String cookie) {
    long id = --localSequence;
    if (!history.add(entry(id, name, origin, source).started(), this::osActive))
      throw new IllegalStateException("Download history is full");
    // A retired row is forgotten now, not only when this fetch ends.
    persist();
    transfers.put(id, TransferState.FETCHING);
    received.put(id, 0L);
    work(network, () -> {
      Uri saved = null;
      String failure = null;
      boolean stopped = false;
      try {
        saved = fetch(id, start, source.pageOrigin, cookie, source.userAgent, name, mime);
      } catch (Cancelled cancel) {
        stopped = true;
      } catch (Refused refused) {
        failure = refused.getMessage();
      } catch (Exception error) {
        failure = "The download failed. Check the connection and try again.";
      }
      Uri result = saved;
      String error = failure;
      boolean wasCancelled = stopped;
      handler.post(() -> {
        received.remove(id);
        transfers.remove(id);
        BrowserDownloadPolicy.Entry current = history.get(id);
        // Removed, cancelled or cleared while running: nothing is re-added. A finished file stays in Downloads.
        if (current == null || wasCancelled)
          return;
        history.replace(current.finished(result == null ? null : result.toString()));
        persist();
        if (update != null)
          update.run();
        if (result == null && error != null)
          message(error);
      });
    }, () -> {
      history.remove(id);
      received.remove(id);
      transfers.remove(id);
    });
  }

  private Uri fetch(long id, String start, String pageOrigin, String cookie, String agent, String name, String mime) throws Exception {
    URL url = new URL(start);
    for (int hop = 0;; hop++) {
      if (hop > MAX_REDIRECTS)
        throw new Refused("The site redirected the download too many times.");
      if (transfers.get(id) == TransferState.CANCELLED)
        throw new Cancelled();
      HttpURLConnection connection = (HttpURLConnection) url.openConnection();
      try {
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(30000);
        connection.setReadTimeout(60000);
        connection.setRequestProperty("Accept-Encoding", "identity");
        if (agent != null && !agent.isEmpty() && agent.length() < 1024 && !agent.matches("(?s).*[\\r\\n].*"))
          connection.setRequestProperty("User-Agent", agent);
        // Only the exact page origin gets the sign-in, on this hop and on any redirect back to it.
        if (cookie != null && BrowserDownloadPolicy.cookieAllowed(url.toString(), pageOrigin, true))
          connection.setRequestProperty("Cookie", cookie);
        int code = connection.getResponseCode();
        if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
          String location = connection.getHeaderField("Location");
          if (!plainAddress(location))
            throw new Refused("The site redirected the download to an invalid address.");
          URL next = new URL(url, location);
          if (!fetchable(next.toString()))
            throw new Refused("The site redirected the download to an address that is not supported.");
          url = next;
          continue;
        }
        if (code < 200 || code >= 300)
          throw new Refused("The site did not provide the file (HTTP " + code + ").");
        String type = BrowserDownloadPolicy.mimeEssence(connection.getContentType());
        String essence = BrowserDownloadPolicy.mimeEssence(mime);
        try (InputStream in = connection.getInputStream()) {
          return publish(in, name, essence != null ? essence : type, id);
        }
      } finally {
        connection.disconnect();
      }
    }
  }

  private Uri publish(File file, String name, String mime) throws Exception {
    try (InputStream in = new FileInputStream(file)) {
      return publish(in, name, mime, 0);
    }
  }

  /** Stream into a pending MediaStore Downloads row; a failed or cancelled copy removes it. */
  private Uri publish(InputStream in, String name, String mime, long id) throws Exception {
    ContentResolver resolver = context.getContentResolver();
    ContentValues values = new ContentValues();
    values.put(MediaStore.MediaColumns.DISPLAY_NAME, UUID.randomUUID().toString().substring(0, 8) + "-" + name);
    String essence = BrowserDownloadPolicy.mimeEssence(mime);
    values.put(MediaStore.MediaColumns.MIME_TYPE,
        essence == null ? "application/octet-stream" : essence);
    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
    values.put(MediaStore.MediaColumns.IS_PENDING, 1);
    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
    if (uri == null)
      throw new IllegalStateException();
    boolean attemptedPublication = false;
    try {
      try (OutputStream out = resolver.openOutputStream(uri)) {
        if (out == null)
          throw new IllegalStateException();
        byte[] buffer = new byte[65536];
        int count;
        long total = 0;
        while ((count = in.read(buffer)) != -1) {
          if (id != 0 && transfers.get(id) == TransferState.CANCELLED)
            throw new Cancelled();
          out.write(buffer, 0, count);
          total += count;
          if (id != 0)
            received.put(id, total);
        }
      }
      ContentValues done = new ContentValues();
      done.put(MediaStore.MediaColumns.IS_PENDING, 0);
      // Cancellation and final publication compete for this exact transfer. The provider call
      // stays on the worker, so removing a list entry never waits for MediaStore.
      if (id != 0 && !transfers.replace(id, TransferState.FETCHING, TransferState.PUBLISHING))
        throw new Cancelled();
      attemptedPublication = true;
      if (resolver.update(uri, done, null, null) != 1)
        throw new IllegalStateException("Pending download could not be published");
      return uri;
    } catch (Exception failure) {
      boolean removed = false;
      try {
        // A provider can commit before reporting an error. Once update was attempted,
        // only delete this owned row if it is still pending in that same operation.
        removed = (attemptedPublication
            ? resolver.delete(uri, MediaStore.MediaColumns.IS_PENDING + "=?", new String[] {"1"})
            : resolver.delete(uri, null, null)) == 1;
      } catch (RuntimeException cleanup) {
        failure.addSuppressed(cleanup);
      }
      if (attemptedPublication && !removed)
        throw new Refused("Could not confirm the save. Check Android Downloads before trying again.");
      throw failure;
    }
  }

  /**
   * The requesting tab navigated or closed: its open review ends unanswered and its dropped or
   * refused requests are forgotten.
   */
  public void cancelReview(String tab) {
    refusals.remove(tab);
    if (Objects.equals(pendingTab, tab) && pending != null)
      pending.dismiss();
  }

  private void cancelTransfer(long id) {
    transfers.replace(id, TransferState.FETCHING, TransferState.CANCELLED);
  }

  /**
   * Removing an entry that is still being fetched by the host stops that fetch: its sign-in cookie
   * is never sent again (on a redirect hop) once the entry, its tab or its site data is gone, and
   * nothing keeps downloading where the user can no longer see or cancel it.
   */
  private boolean removeEntries(Predicate<BrowserDownloadPolicy.Entry> match) {
    return !history.removeWhere(entry -> {
      if (!match.test(entry))
        return false;
      if (entry.id < 0 && entry.running)
        cancelTransfer(entry.id);
      return true;
    }).isEmpty();
  }

  /** A private tab closed: forget its in-memory entries and stop its unfinished signed-in fetches. Files already saved stay in Downloads. */
  public void forgetPrivate(String tab) {
    boolean changed = removeEntries(entry -> entry.ephemeral && tab.equals(entry.tab));
    if (changed && update != null)
      update.run();
  }

  /** Clear browsing data: the download list (normal and private); unfinished signed-in fetches stop. Saved files and OS transfers (which never carry a cookie) remain. */
  public void clearHistory() {
    removeEntries(entry -> true);
    persist();
    if (listing != null) {
      listing.dismiss();
      listing = null;
    }
  }

  /** Clear data for this site: entries of the cleared site or its subdomains; their unfinished signed-in fetches stop. */
  public void clearSite(String site) {
    if (site == null || site.isEmpty())
      return;
    boolean changed = removeEntries(entry -> BrowserWebOrigin.withinSite(entry.origin, site));
    persist();
    if (changed && update != null)
      update.run();
  }

  /** Shows the download list with live status. */
  public void show() {
    if (closed)
      return;
    if (listing != null) {
      listing.dismiss();
      listing = null;
    }
    LinearLayout layout = new LinearLayout(context);
    layout.setOrientation(LinearLayout.VERTICAL);
    int padding = (int) (16 * context.getResources().getDisplayMetrics().density);
    layout.setPadding(padding, padding, padding, padding);
    ScrollView scroll = new ScrollView(context);
    scroll.addView(layout);
    listing = new AlertDialog.Builder(context).setTitle("Downloads").setView(scroll).setPositiveButton("Close", null).create();
    AlertDialog list = listing;
    Rows rows = new Rows(layout);
    // Provider queries run on a worker; only the main thread touches the rows.
    Runnable poll = new Runnable() {
      public void run() {
        if (listing != list)
          return;
        handler.removeCallbacks(this);
        List<BrowserDownloadPolicy.Entry> entries = history.all();
        Runnable next = this;
        work(statusReader, () -> {
          Map<Long, Status> read = new HashMap<>();
          for (BrowserDownloadPolicy.Entry entry : entries)
            read.put(entry.id, status(entry));
          handler.post(() -> {
            if (listing != list)
              return;
            render(rows, entries, read);
            handler.removeCallbacks(next);
            handler.postDelayed(next, 1000);
          });
        }, () -> {});
      }
    };
    list.setOnDismissListener(dialog -> {
      handler.removeCallbacks(poll);
      if (listing == list) {
        update = null;
        listing = null;
      }
    });
    update = poll;
    list.show();
    poll.run();
  }

  /** One list row's text and whether its transfer is still in progress. */
  private static final class Status {
    final String text;
    final boolean active;

    Status(String text, boolean active) {
      this.text = text;
      this.active = active;
    }
  }

  /** The open list's row views, keyed by entry id so a refresh updates them in place. */
  private static final class Rows {
    final LinearLayout layout;
    final Map<Long, TextView> texts = new HashMap<>();
    final Map<Long, Button> controls = new HashMap<>();
    final Set<Long> active = new HashSet<>();
    List<Long> shown;

    Rows(LinearLayout layout) {
      this.layout = layout;
    }
  }

  /** Whether an OS transfer is still pending, running or paused. An unreadable row counts as in progress. */
  private boolean osActive(BrowserDownloadPolicy.Entry entry) {
    if (entry.id < 0 || manager == null)
      return false;
    try (Cursor cursor = manager.query(new DownloadManager.Query().setFilterById(entry.id))) {
      if (cursor == null || !cursor.moveToFirst())
        return false;
      int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
      return status == DownloadManager.STATUS_PENDING || status == DownloadManager.STATUS_RUNNING
          || status == DownloadManager.STATUS_PAUSED;
    } catch (Exception unavailable) {
      return true;
    }
  }

  /** DownloadManager's reason for a paused or failed transfer, in plain words. */
  private static String reasonLabel(int status, int reason) {
    if (status == DownloadManager.STATUS_PAUSED) {
      switch (reason) {
        case DownloadManager.PAUSED_WAITING_FOR_NETWORK: return "Waiting for network";
        case DownloadManager.PAUSED_QUEUED_FOR_WIFI: return "Waiting for Wi-Fi";
        case DownloadManager.PAUSED_WAITING_TO_RETRY: return "Waiting to retry";
        default: return "Waiting";
      }
    }
    switch (reason) {
      case DownloadManager.ERROR_INSUFFICIENT_SPACE: return "Failed · Storage full";
      case DownloadManager.ERROR_HTTP_DATA_ERROR:
      case DownloadManager.ERROR_CANNOT_RESUME: return "Failed · Download interrupted";
      default: return reason >= 400 && reason < 600 ? "Failed · Server refused the file" : "Failed";
    }
  }

  private String localLabel(BrowserDownloadPolicy.Entry entry) {
    if (entry.running)
      return "Downloading · " + size(received.getOrDefault(entry.id, 0L));
    if (entry.failed)
      return "Failed";
    try (Cursor cursor = context.getContentResolver().query(Uri.parse(entry.uri == null ? "" : entry.uri), new String[] {MediaStore.MediaColumns.SIZE}, null, null, null)) {
      if (cursor != null && cursor.moveToFirst())
        return "Saved to Downloads · " + size(cursor.getLong(0));
    } catch (Exception unavailable) {
      return "Status unavailable";
    }
    return "Removed from Android downloads";
  }

  /** Reads one entry's status from DownloadManager or MediaStore; runs on the status worker. */
  private Status status(BrowserDownloadPolicy.Entry entry) {
    long id = entry.id;
    int status = 0, reason = 0;
    long bytes = 0, total = -1;
    String label;
    if (id < 0)
      label = localLabel(entry);
    else {
      try (Cursor cursor = manager.query(new DownloadManager.Query().setFilterById(id))) {
        if (cursor != null && cursor.moveToFirst()) {
          status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
          reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
          bytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
          total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
        }
      } catch (Exception unavailable) {
        status = -1;
      }
      switch (status) {
        case DownloadManager.STATUS_SUCCESSFUL: label = "Complete · " + size(bytes); break;
        case DownloadManager.STATUS_FAILED:
        case DownloadManager.STATUS_PAUSED: label = reasonLabel(status, reason); break;
        case DownloadManager.STATUS_RUNNING: label = "Downloading · " + size(bytes) + " / " + size(total); break;
        case DownloadManager.STATUS_PENDING: label = "Queued"; break;
        case -1: label = "Status unavailable"; break;
        default: label = "Removed from Android downloads";
      }
    }
    if (entry.ephemeral)
      label += " · Private tab";
    boolean active = (id < 0 && entry.running)
        || (id > 0 && (status == DownloadManager.STATUS_PENDING || status == DownloadManager.STATUS_RUNNING || status == DownloadManager.STATUS_PAUSED));
    return new Status(entry.name + "\n" + (entry.origin == null ? "" : entry.origin) + "\n" + label, active);
  }

  /**
   * Applies statuses read from {@code entries}. Rows are rebuilt only when the set of entries
   * changes; otherwise their text and button change in place, so a press or screen-reader focus
   * survives a refresh. Entries removed since the read are skipped.
   */
  private void render(Rows rows, List<BrowserDownloadPolicy.Entry> entries, Map<Long, Status> read) {
    List<Long> ids = new ArrayList<>();
    for (BrowserDownloadPolicy.Entry entry : entries)
      if (history.get(entry.id) != null)
        ids.add(entry.id);
    if (!ids.equals(rows.shown)) {
      rows.shown = ids;
      rows.layout.removeAllViews();
      rows.texts.clear();
      rows.controls.clear();
      rows.active.clear();
      if (ids.isEmpty()) {
        TextView empty = new TextView(context);
        empty.setText("No downloads yet.");
        rows.layout.addView(empty);
        return;
      }
      for (long id : ids) {
        TextView text = new TextView(context);
        text.setPadding(0, 12, 0, 8);
        rows.layout.addView(text);
        rows.texts.put(id, text);
        Button control = new Button(context);
        control.setOnClickListener(view -> removeFromList(id, rows.active.contains(id)));
        rows.layout.addView(control);
        rows.controls.put(id, control);
      }
    }
    for (long id : ids) {
      Status status = read.get(id);
      BrowserDownloadPolicy.Entry entry = history.get(id);
      TextView text = rows.texts.get(id);
      if (!status.text.contentEquals(text.getText()))
        text.setText(status.text);
      if (status.active)
        rows.active.add(id);
      else
        rows.active.remove(id);
      String action = status.active ? "Cancel download" : "Remove entry";
      Button control = rows.controls.get(id);
      if (!action.contentEquals(control.getText())) {
        control.setText(action);
        control.setContentDescription((status.active ? "Cancel download " : "Remove download entry ") + entry.name);
      }
    }
  }

  /**
   * A row's button. A transfer shown as in progress is cancelled only before final publication
   * is admitted. A transfer that has reached publication keeps any file it saves and loses its row.
   */
  private void removeFromList(long id, boolean shownActive) {
    BrowserDownloadPolicy.Entry entry = history.get(id);
    if (entry == null)
      return;
    try {
      if (shownActive) {
        if (id > 0 && osActive(entry))
          manager.remove(id);
        else if (id < 0 && entry.running)
          cancelTransfer(id);
      }
      history.remove(id);
      persist();
      if (update != null)
        update.run();
    } catch (Exception error) {
      message("Android could not cancel this download. Try again.");
    }
  }

  /** Dismiss only UI; OS-owned transfers and durable history remain intact. */
  public void dismissDialogs() {
    if (update != null)
      handler.removeCallbacks(update);
    update = null;
    AlertDialog review = pending, list = listing, shown = notice;
    pending = null;
    pendingTab = null;
    listing = null;
    notice = null;
    if (review != null)
      review.dismiss();
    if (list != null)
      list.dismiss();
    if (shown != null)
      shown.dismiss();
  }

  public void destroy() {
    closed = true;
    dismissDialogs();
    for (long id : transfers.keySet())
      cancelTransfer(id);
    io.shutdown();
    network.shutdown();
    statusReader.shutdown();
  }

  /** Where blob: and data: captures are written before review. */
  public File captureDirectory() {
    return new File(context.getCacheDir(), "browser-captures");
  }

  /** Startup: remove captures abandoned by a previous process. */
  public void purgeStaleCaptures() {
    File[] stale = captureDirectory().listFiles();
    if (stale != null)
      for (File file : stale)
        file.delete();
  }
}
