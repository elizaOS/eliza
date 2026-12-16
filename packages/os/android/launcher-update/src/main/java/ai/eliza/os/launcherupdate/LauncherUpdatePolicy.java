// spec/os/launcherUpdate/index.md, "Story: Read the update channel"; spec/os/launcherUpdate/index.md, "Story: Install an update"
package ai.eliza.os.launcherupdate;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocketFactory;

public final class LauncherUpdatePolicy {
  private LauncherUpdatePolicy() {}

  public static final long UPDATE_MAX_BYTES = 2L << 30;
  public static final long FREE_SPACE_HEADROOM_BYTES = 256L << 20;
  public static final int MAX_UPDATE_REDIRECTS = 5;
  public static final int UPDATE_MANIFEST_LIMIT = 64 * 1024;
  public static final int MAX_BACKGROUND_FAILURES = 3;
  public static final long UPDATE_DEADLINE_NANOS = TimeUnit.HOURS.toNanos(6);

  private static final Set<String> LOOPBACK_HOSTS = Set.of("127.0.0.1", "localhost", "10.0.2.2");
  private static final Pattern CONTENT_RANGE = Pattern.compile("^bytes\\s+([0-9]+)-([0-9]+)/([0-9]+)$");
  private static final Pattern FAILURE_JSON = Pattern.compile(
    "^\\{\\s*\"versionCode\"\\s*:\\s*([1-9][0-9]{0,17})\\s*,\\s*\"sha256\"\\s*:\\s*\"([0-9a-f]{64})\"\\s*,\\s*\"failures\"\\s*:\\s*([0-9]{1,9})\\s*\\}$");

  public static Pattern bindingPattern(String scheme) {
    return Pattern.compile(
      Pattern.quote(scheme) + "://([^/]+)/([1-9][0-9]{0,17})/[0-9a-f]{64}/([0-9a-f]{64})/([0-9]+)(/intent)?(/automatic)?");
  }

  public static final class UpdateMismatch extends IOException {
    public UpdateMismatch(String message) { super(message); }
  }

  public static final class InsufficientStorageException extends IOException {
    public InsufficientStorageException(String message) { super(message); }
  }

  public record BackgroundEnv(
    boolean sdk31Plus,
    boolean booted30s,
    boolean unlocked,
    boolean screenOff,
    boolean audioQuiet,
    boolean inCall,
    boolean capturing,
    boolean silentEligible
  ) {}

  public static boolean backgroundAdmitted(BackgroundEnv env) {
    return env != null
      && env.sdk31Plus()
      && env.booted30s()
      && env.unlocked()
      && env.screenOff()
      && env.audioQuiet()
      && !env.inCall()
      && !env.capturing()
      && env.silentEligible();
  }

  public static boolean backgroundQuarantined(int failures) {
    return failures >= MAX_BACKGROUND_FAILURES;
  }

  public static boolean hasFreeSpaceHeadroom(long usableBytes, long sizeBytes) {
    return sizeBytes > 0 && sizeBytes <= UPDATE_MAX_BYTES && usableBytes >= 2L * sizeBytes + FREE_SPACE_HEADROOM_BYTES;
  }

  public static URI requireHttpsUpdateUri(String url) throws IOException {
    return requireUpdateUri(url, Collections.emptySet(), false);
  }

  public static URI requireUpdateUri(String url, Set<String> allowedHosts, boolean allowCleartextLoopbackInDebug) throws IOException {
    if (url == null || url.isBlank()) throw new IOException("Update URL is invalid");
    final URI uri;
    try { uri = URI.create(url.trim()); }
    catch (IllegalArgumentException invalid) { throw new IOException("Update URL is invalid", invalid); }
    String scheme = uri.getScheme();
    String host = uri.getHost();
    if (host == null || host.isBlank() || uri.getUserInfo() != null) {
      throw new IOException("Update URL is invalid");
    }
    String normalizedHost = host.toLowerCase(Locale.ROOT);
    boolean isHttps = "https".equalsIgnoreCase(scheme);
    boolean isDebugLoopbackHttp = allowCleartextLoopbackInDebug && "http".equalsIgnoreCase(scheme)
      && LOOPBACK_HOSTS.contains(normalizedHost);
    if (!isHttps && !isDebugLoopbackHttp) {
      throw new IOException("Update URL must use HTTPS");
    }
    if (allowedHosts != null && !allowedHosts.isEmpty() && !isDebugLoopbackHttp && !allowedHosts.contains(normalizedHost)) {
      throw new IOException("Update host is outside allowed channel hosts: " + normalizedHost);
    }
    return uri;
  }

  public static String resolveManifestUrl(
    boolean debug,
    String defaultUrl,
    String debugOverride,
    Set<String> allowedHosts,
    boolean allowCleartextLoopbackInDebug
  ) throws IOException {
    if (!debug) return requireUpdateUri(defaultUrl, allowedHosts, false).toString();
    if (debugOverride == null || debugOverride.isBlank()) {
      return requireUpdateUri(defaultUrl, allowedHosts, allowCleartextLoopbackInDebug).toString();
    }
    return requireUpdateUri(debugOverride, Collections.emptySet(), allowCleartextLoopbackInDebug).toString();
  }

  public static void checkOfferDeadline(long deadline) throws IOException {
    if (deadline != 0 && (deadline - System.nanoTime() <= 0 || Thread.currentThread().isInterrupted())) {
      throw new IOException("Update offer timed out");
    }
  }

  public static HttpURLConnection openUpdateConnection(
    String url,
    Set<String> allowedHosts,
    boolean allowCleartextLoopbackInDebug,
    int connectMillis,
    int readMillis,
    boolean noCache,
    long rangeStart,
    long deadline,
    Consumer<HttpURLConnection> track,
    SSLSocketFactory tlsFactory
  ) throws IOException {
    URI current = requireUpdateUri(url, allowedHosts, allowCleartextLoopbackInDebug);
    for (int hop = 0; hop <= MAX_UPDATE_REDIRECTS; hop++) {
      checkOfferDeadline(deadline);
      HttpURLConnection connection = (HttpURLConnection) current.toURL().openConnection();
      try {
        if (tlsFactory != null && connection instanceof HttpsURLConnection https) {
          https.setSSLSocketFactory(tlsFactory);
        }
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(connectMillis);
        connection.setReadTimeout(readMillis);
        connection.setUseCaches(false);
        if (noCache) connection.setRequestProperty("Cache-Control", "no-cache");
        if (rangeStart > 0) connection.setRequestProperty("Range", "bytes=" + rangeStart + "-");
        if (track != null) track.accept(connection);
        int status = connection.getResponseCode();
        checkOfferDeadline(deadline);
        if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
          String location = connection.getHeaderField("Location");
          connection.disconnect();
          if (location == null || location.isBlank() || hop == MAX_UPDATE_REDIRECTS) {
            throw new IOException("Update redirect refused");
          }
          final URI next;
          try { next = current.resolve(location.trim()); }
          catch (IllegalArgumentException invalid) { throw new IOException("Update redirect invalid", invalid); }
          current = requireUpdateUri(next.toString(), allowedHosts, allowCleartextLoopbackInDebug);
          continue;
        }
        return connection;
      } catch (IOException | RuntimeException failed) {
        connection.disconnect();
        throw failed;
      }
    }
    throw new IOException("Update redirect refused");
  }

  public static byte[] readUpdateManifest(HttpURLConnection connection, long deadline) throws IOException {
    try {
      checkOfferDeadline(deadline);
      int status = connection.getResponseCode();
      checkOfferDeadline(deadline);
      if (status == 404) return null;
      if (status != 200) throw new IOException("Update unavailable");
      try (InputStream in = connection.getInputStream()) {
        InputStream bounded = deadline != 0 ? new FilterInputStream(in) {
          @Override public int read(byte[] buffer, int offset, int length) throws IOException {
            checkOfferDeadline(deadline);
            int count = super.read(buffer, offset, length);
            checkOfferDeadline(deadline);
            return count;
          }
        } : in;
        byte[] manifest = LauncherUpdateUtil.readBounded(bounded, UPDATE_MANIFEST_LIMIT);
        long length = connection.getContentLengthLong();
        String encoding = connection.getContentEncoding();
        if (length >= 0 && (encoding == null || "identity".equalsIgnoreCase(encoding)) && manifest.length != length) {
          throw new IOException("Incomplete update manifest");
        }
        return manifest;
      }
    } finally {
      connection.disconnect();
    }
  }

  public static void copyVerified(
    InputStream in,
    OutputStream out,
    long sizeBytes,
    String sha256,
    long deadline,
    Runnable checkCancelled
  ) throws IOException {
    if (sizeBytes <= 0 || sizeBytes > UPDATE_MAX_BYTES || !LauncherUpdateUtil.isSha256Hex(sha256)) {
      throw new IOException("Update not admitted");
    }
    MessageDigest digest = LauncherUpdateUtil.sha256();
    byte[] buffer = new byte[65536];
    long total = 0;
    for (int count; (count = in.read(buffer)) != -1; ) {
      if (checkCancelled != null) checkCancelled.run();
      if (Thread.currentThread().isInterrupted()) throw new IOException("Update stopped");
      if (deadline != 0 && System.nanoTime() >= deadline) throw new IOException("Update took too long");
      total += count;
      if (total > sizeBytes) throw new UpdateMismatch("Update larger than declared");
      digest.update(buffer, 0, count);
      out.write(buffer, 0, count);
    }
    if (total != sizeBytes || !LauncherUpdateUtil.hex(digest.digest()).equals(sha256)) {
      throw new UpdateMismatch("Update does not match its manifest");
    }
  }

  public static void verifyFile(Path file, long sizeBytes, String sha256, long deadline, Runnable checkCancelled) throws IOException {
    if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) throw new UpdateMismatch("Staged update missing");
    try (InputStream in = Files.newInputStream(file, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
      copyVerified(in, OutputStream.nullOutputStream(), sizeBytes, sha256, deadline, checkCancelled);
    }
  }

  public static boolean validContentRange(String header, long expectedStart, long expectedTotal) {
    if (header == null || expectedStart <= 0 || expectedTotal <= expectedStart) return false;
    Matcher match = CONTENT_RANGE.matcher(header.trim());
    if (!match.matches()) return false;
    try {
      long start = Long.parseLong(match.group(1));
      long end = Long.parseLong(match.group(2));
      long total = Long.parseLong(match.group(3));
      return start == expectedStart && end == expectedTotal - 1 && total == expectedTotal;
    } catch (NumberFormatException overflow) {
      return false;
    }
  }

  @FunctionalInterface
  public interface RangeConnectionOpener {
    HttpURLConnection open(String url, long rangeStart) throws IOException;
  }

  public static final class ResumableStaging {
    private ResumableStaging() {}

    public record StageResult(Path apk, boolean reused) {}

    public static Path stagedApk(Path stageDir, String sha256) { return stageDir.resolve(sha256 + ".apk"); }
    public static Path partialApk(Path stageDir, String sha256) { return stageDir.resolve(sha256 + ".partial"); }
    public static void pruneAll(Path stageDir) { pruneExcept(stageDir, null, null); }

    public static void pruneExcept(Path stageDir, String keepPrimary, String keepSecondary) {
      if (!Files.isDirectory(stageDir, LinkOption.NOFOLLOW_LINKS)) return;
      try (DirectoryStream<Path> entries = Files.newDirectoryStream(stageDir)) {
        for (Path entry : entries) {
          String name = entry.getFileName().toString();
          if (name.equals(keepPrimary) || name.equals(keepSecondary)) continue;
          try { Files.deleteIfExists(entry); }
          catch (IOException ignored) {}
        }
      } catch (IOException ignored) {}
    }

    public static StageResult stageVerified(
      Path stageDir,
      String apkUrl,
      long sizeBytes,
      String sha256,
      long deadlineNanos,
      LongSupplier usableSpaceBytes,
      RangeConnectionOpener opener,
      Runnable checkCancelled
    ) throws IOException {
      if (sizeBytes <= 0 || sizeBytes > UPDATE_MAX_BYTES || !LauncherUpdateUtil.isSha256Hex(sha256)) {
        throw new IOException("Update not admitted");
      }
      Path dir = stageDir.toAbsolutePath().normalize();
      Files.createDirectories(dir);
      if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
        throw new IOException("Invalid update staging directory");
      }

      String apkName = sha256 + ".apk";
      String partialName = sha256 + ".partial";
      Path finalApk = dir.resolve(apkName);
      Path partial = dir.resolve(partialName);

      pruneExcept(dir, apkName, partialName);

      if (Files.isRegularFile(finalApk, LinkOption.NOFOLLOW_LINKS)) {
        try {
          verifyFile(finalApk, sizeBytes, sha256, deadlineNanos, checkCancelled);
          Files.deleteIfExists(partial);
          return new StageResult(finalApk, true);
        } catch (UpdateMismatch invalid) {
          Files.deleteIfExists(finalApk);
        }
      } else if (Files.exists(finalApk, LinkOption.NOFOLLOW_LINKS)) {
        Files.deleteIfExists(finalApk);
      }

      long existing = 0;
      if (Files.isRegularFile(partial, LinkOption.NOFOLLOW_LINKS)) {
        existing = Files.size(partial);
        if (existing > sizeBytes) {
          Files.deleteIfExists(partial);
          existing = 0;
        } else if (existing == sizeBytes) {
          try {
            verifyFile(partial, sizeBytes, sha256, deadlineNanos, checkCancelled);
            syncAndPromote(dir, partial, finalApk);
            pruneExcept(dir, apkName, null);
            return new StageResult(finalApk, true);
          } catch (UpdateMismatch invalid) {
            Files.deleteIfExists(partial);
            existing = 0;
          }
        }
      } else if (Files.exists(partial, LinkOption.NOFOLLOW_LINKS)) {
        Files.deleteIfExists(partial);
      }

      if (!hasFreeSpaceHeadroom(usableSpaceBytes.getAsLong(), sizeBytes)) {
        throw new InsufficientStorageException("Insufficient free space for update");
      }

      for (int attempt = 0; attempt < 2; attempt++) {
        HttpURLConnection connection = opener.open(apkUrl, existing);
        try {
          int status = connection.getResponseCode();
          if (existing > 0 && status == 416) {
            Files.deleteIfExists(partial);
            existing = 0;
            continue;
          }
          boolean append;
          long expectedRemaining;
          if (existing > 0 && status == 206) {
            if (!validContentRange(connection.getHeaderField("Content-Range"), existing, sizeBytes)) {
              throw new IOException("Invalid update content range");
            }
            long length = connection.getContentLengthLong();
            String encoding = connection.getContentEncoding();
            expectedRemaining = sizeBytes - existing;
            if (length >= 0 && (encoding == null || "identity".equalsIgnoreCase(encoding)) && length != expectedRemaining) {
              throw new IOException("Unexpected update range length");
            }
            append = true;
          } else if (status == 200) {
            long length = connection.getContentLengthLong();
            String encoding = connection.getContentEncoding();
            if (length >= 0 && (encoding == null || "identity".equalsIgnoreCase(encoding)) && length != sizeBytes) {
              throw new UpdateMismatch("Update size does not match its manifest");
            }
            Files.deleteIfExists(partial);
            existing = 0;
            expectedRemaining = sizeBytes;
            append = false;
          } else {
            throw new IOException("Update unavailable");
          }

          try (InputStream in = connection.getInputStream();
               OutputStream out = append
                 ? Files.newOutputStream(partial, StandardOpenOption.WRITE, StandardOpenOption.APPEND, LinkOption.NOFOLLOW_LINKS)
                 : Files.newOutputStream(partial, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
            byte[] buffer = new byte[65536];
            long written = 0;
            for (int count; (count = in.read(buffer)) != -1; ) {
              if (checkCancelled != null) checkCancelled.run();
              if (Thread.currentThread().isInterrupted()) throw new IOException("Update stopped");
              if (deadlineNanos != 0 && System.nanoTime() >= deadlineNanos) throw new IOException("Update took too long");
              written += count;
              if (written > expectedRemaining) throw new UpdateMismatch("Update larger than declared");
              out.write(buffer, 0, count);
            }
            out.flush();
            if (written < expectedRemaining) throw new IOException("Incomplete update download");
          } catch (UpdateMismatch oversize) {
            Files.deleteIfExists(partial);
            throw oversize;
          }
          break;
        } finally {
          connection.disconnect();
        }
      }

      try {
        verifyFile(partial, sizeBytes, sha256, deadlineNanos, checkCancelled);
      } catch (UpdateMismatch invalid) {
        Files.deleteIfExists(partial);
        throw invalid;
      }
      syncAndPromote(dir, partial, finalApk);
      pruneExcept(dir, apkName, null);
      return new StageResult(finalApk, false);
    }

    private static void syncAndPromote(Path dir, Path partial, Path finalApk) throws IOException {
      try (FileChannel channel = FileChannel.open(partial, StandardOpenOption.WRITE)) {
        channel.force(true);
      }
      Files.move(partial, finalApk, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      try (FileChannel dirChannel = FileChannel.open(dir, StandardOpenOption.READ)) {
        dirChannel.force(true);
      } catch (IOException ignored) {}
    }
  }

  public static final class FailureQuarantine {
    private static final Object LOCK = new Object();

    private record Entry(long versionCode, String sha256, int failures) {}

    private final Path file;

    public FailureQuarantine(Path file) {
      this.file = Objects.requireNonNull(file).toAbsolutePath().normalize();
    }

    public int failureCount(long versionCode, String sha256) {
      synchronized (LOCK) {
        if (versionCode < 1 || !LauncherUpdateUtil.isSha256Hex(sha256)) return 0;
        Entry current = read();
        if (current == null || current.versionCode() != versionCode || !current.sha256().equals(sha256)) return 0;
        return current.failures();
      }
    }

    public boolean isQuarantined(long versionCode, String sha256) {
      return backgroundQuarantined(failureCount(versionCode, sha256));
    }

    public int recordFailure(long versionCode, String sha256) throws IOException {
      synchronized (LOCK) {
        if (versionCode < 1 || !LauncherUpdateUtil.isSha256Hex(sha256)) {
          throw new IllegalArgumentException("Invalid quarantine target");
        }
        Entry current = read();
        int next = current != null && current.versionCode() == versionCode && current.sha256().equals(sha256)
          ? Math.min(current.failures() + 1, 1000)
          : 1;
        write(new Entry(versionCode, sha256, next));
        return next;
      }
    }

    public void clear() throws IOException {
      synchronized (LOCK) {
        Files.deleteIfExists(file);
        Path parent = file.getParent();
        if (parent != null && Files.isDirectory(parent, LinkOption.NOFOLLOW_LINKS)) {
          try (FileChannel channel = FileChannel.open(parent, StandardOpenOption.READ)) {
            channel.force(true);
          } catch (IOException ignored) {}
        }
      }
    }

    private Entry read() {
      try {
        BasicFileAttributes attrs = Files.readAttributes(file, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!attrs.isRegularFile() || attrs.size() > 512) return null;
        String text = new String(Files.readAllBytes(file), StandardCharsets.UTF_8).trim();
        Matcher match = FAILURE_JSON.matcher(text);
        if (!match.matches()) return null;
        return new Entry(Long.parseLong(match.group(1)), match.group(2), Integer.parseInt(match.group(3)));
      } catch (IOException | NumberFormatException absentOrMalformed) {
        return null;
      }
    }

    private void write(Entry entry) throws IOException {
      Path parent = file.getParent();
      if (parent != null) Files.createDirectories(parent);
      Path temp = file.resolveSibling(file.getFileName() + ".next");
      String json = String.format(Locale.ROOT, "{\"versionCode\":%d,\"sha256\":\"%s\",\"failures\":%d}",
        entry.versionCode(), entry.sha256(), entry.failures());
      byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
      try (FileOutputStream stream = new FileOutputStream(temp.toFile())) {
        stream.write(bytes);
        stream.flush();
        stream.getFD().sync();
      }
      Files.move(temp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      if (parent != null) {
        try (FileChannel channel = FileChannel.open(parent, StandardOpenOption.READ)) {
          channel.force(true);
        } catch (IOException ignored) {}
      }
    }
  }

  public interface BridgeHandle {
    String bridgeId();
  }

  public static final class UpdateBarrier<B extends BridgeHandle> {
    public static final class Preparation<B extends BridgeHandle> {
      public final String id = UUID.randomUUID().toString();
      public final B owner;
      public final boolean automatic;
      public final CompletableFuture<Boolean> ready = new CompletableFuture<>();
      final Set<B> waiting = new HashSet<>();
      final Set<B> acknowledged = new HashSet<>();
      final Set<String> resumeEligible = new HashSet<>();
      public boolean sealed;
      boolean invalid;

      Preparation(B owner, boolean automatic, Set<B> currentBridges) {
        this.owner = owner;
        this.automatic = automatic;
        this.waiting.addAll(currentBridges);
        if (this.waiting.isEmpty()) this.ready.complete(true);
      }
    }

    public record Started<B extends BridgeHandle>(Preparation<B> preparation, List<B> participants) {}

    public record Resume(String id, String initiatingBridge, Set<String> eligible) {
      Resume(Preparation<?> preparation) {
        this(
          preparation.id,
          preparation.owner == null ? null : preparation.owner.bridgeId(),
          Collections.unmodifiableSet(new HashSet<>(preparation.resumeEligible))
        );
      }
    }

    public record Settled(String activationId, String outcome, String resumeBridge) {}

    private final Object lock = new Object();
    private final Set<B> bridges = new HashSet<>();
    private volatile Preparation<B> activation;
    private Resume resume;
    private String settledActivation;
    private String settledOutcome;
    private String settledResumeBridge;

    public Object lock() { return lock; }
    public Preparation<B> currentActivation() { return activation; }
    public List<B> liveBridges() { synchronized (lock) { return new ArrayList<>(bridges); } }

    public Preparation<B> register(B bridge) {
      synchronized (lock) {
        bridges.add(bridge);
        Preparation<B> pending = activation;
        if (pending != null && !pending.sealed) {
          if (pending.ready.isDone()) pending.invalid = true;
          else pending.waiting.add(bridge);
        }
        return pending;
      }
    }

    private void invalidateUnsealed() {
      if (activation != null && !activation.sealed) {
        activation.invalid = true;
        activation.ready.complete(false);
      }
    }

    public void documentChanged(B bridge) {
      synchronized (lock) {
        if (bridges.contains(bridge)) invalidateUnsealed();
      }
    }

    public void retire(B bridge) {
      synchronized (lock) {
        bridges.remove(bridge);
        if (bridge.bridgeId().equals(settledResumeBridge)) settledResumeBridge = null;
        if (activation != null && activation.owner == bridge) activation.ready.complete(false);
        invalidateUnsealed();
      }
    }

    public Started<B> begin(B owner, boolean automatic) {
      synchronized (lock) {
        Preparation<B> prep = new Preparation<>(owner, automatic, bridges);
        activation = prep;
        return new Started<>(prep, new ArrayList<>(bridges));
      }
    }

    public boolean acknowledge(B bridge, String activationId, String bridgeId, boolean isReady, Boolean resumeEligible) {
      synchronized (lock) {
        Preparation<B> pending = activation;
        if (pending == null || pending.invalid || pending.sealed
          || !pending.id.equals(activationId) || !bridge.bridgeId().equals(bridgeId)
          || (Boolean.TRUE.equals(resumeEligible) && !isReady)
          || !pending.waiting.remove(bridge)) {
          return false;
        }
        if (!isReady) {
          pending.invalid = true;
          pending.ready.complete(false);
        } else {
          pending.acknowledged.add(bridge);
          if (Boolean.TRUE.equals(resumeEligible)) pending.resumeEligible.add(bridge.bridgeId());
          if (pending.waiting.isEmpty()) pending.ready.complete(true);
        }
        return true;
      }
    }

    public void seal(Preparation<B> prep) throws IOException {
      synchronized (lock) {
        if (activation != prep || prep.invalid || !prep.waiting.isEmpty() || !prep.acknowledged.containsAll(bridges)) {
          throw new IOException("Update renderers changed");
        }
        prep.sealed = true;
        resume = new Resume(prep);
      }
    }

    public List<B> settle(String id, String outcome, B confirmingOwner) {
      synchronized (lock) {
        if (id.equals(settledActivation)) return null;
        settledActivation = id;
        settledOutcome = outcome;
        settledResumeBridge = null;
        Resume currentResume = resume;
        if (currentResume != null && id.equals(currentResume.id())) {
          resume = null;
          if ("canceled".equals(outcome)) {
            if (confirmingOwner != null && bridges.contains(confirmingOwner)
              && currentResume.eligible().contains(confirmingOwner.bridgeId())) {
              settledResumeBridge = confirmingOwner.bridgeId();
            } else if (currentResume.initiatingBridge() != null
              && currentResume.eligible().contains(currentResume.initiatingBridge())
              && bridges.stream().anyMatch(bridge -> currentResume.initiatingBridge().equals(bridge.bridgeId()))) {
              settledResumeBridge = currentResume.initiatingBridge();
            }
          }
        }
        if (activation != null && activation.id.equals(id)) activation = null;
        return new ArrayList<>(bridges);
      }
    }

    public void clearActivationIf(Preparation<B> prep) {
      synchronized (lock) {
        if (activation == prep) activation = null;
      }
    }

    public Settled settledSnapshot() {
      synchronized (lock) {
        return settledActivation == null ? null : new Settled(settledActivation, settledOutcome, settledResumeBridge);
      }
    }
  }

  public static final class ConfirmationReceiptStore {
    private static final int VERSION = 1;
    private static final int MAX_URI = 1024;

    private record Receipt(String owner, String uri, boolean opened) {}

    private final Path file;

    public ConfirmationReceiptStore(Path file) {
      this.file = Objects.requireNonNull(file).toAbsolutePath().normalize();
    }

    public static String ownerKey(RuntimeUpdatePause.Record record) {
      return record.id + ":" + record.session + ":" + record.boot + ":" + record.baselineCode
        + ":" + record.baselineDigest + ":" + record.targetCode + ":" + record.targetDigest + ":" + record.signer;
    }

    public synchronized boolean capture(RuntimeUpdatePause.Record record, String encodedUri) throws IOException {
      String uri = encodedUri == null ? "" : encodedUri;
      if (uri.length() > MAX_URI) throw new IOException("Invalid update confirmation record");
      Receipt before = read();
      String key = ownerKey(record);
      boolean opened = before != null && key.equals(before.owner()) && before.opened();
      if (opened && !uri.isEmpty()) return false;
      if (before == null || !key.equals(before.owner()) || !uri.equals(before.uri())) {
        write(new Receipt(key, uri, opened));
      }
      return true;
    }

    public synchronized String readUnopenedUri(RuntimeUpdatePause.Record record) throws IOException {
      Receipt receipt = read();
      return receipt != null && !receipt.opened() && ownerKey(record).equals(receipt.owner()) ? receipt.uri() : null;
    }

    public synchronized boolean markOpened(RuntimeUpdatePause.Record record, String encodedUri) throws IOException {
      Receipt receipt = read();
      if (receipt == null || !ownerKey(record).equals(receipt.owner())) return false;
      String uri = encodedUri == null ? "" : encodedUri;
      if (!receipt.uri().equals(uri)) return false;
      if (!receipt.opened()) write(new Receipt(receipt.owner(), receipt.uri(), true));
      return true;
    }

    public synchronized void retire(RuntimeUpdatePause.Record record) throws IOException {
      Receipt receipt = read();
      if (receipt != null && ownerKey(record).equals(receipt.owner())) {
        Files.deleteIfExists(file);
        syncParent();
      }
    }

    private Receipt read() throws IOException {
      final BasicFileAttributes attrs;
      try { attrs = Files.readAttributes(file, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS); }
      catch (NoSuchFileException absent) { return null; }
      if (!attrs.isRegularFile() || attrs.size() > 2048) throw new IOException("Invalid update confirmation record");
      try (InputStream stream = Files.newInputStream(file, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS);
           DataInputStream input = new DataInputStream(stream)) {
        if (input.readInt() != VERSION) throw new IOException("Unknown update confirmation record");
        Receipt receipt = new Receipt(input.readUTF(), input.readUTF(), input.readBoolean());
        if (receipt.owner().length() > 320 || receipt.uri().length() > MAX_URI || input.read() != -1) {
          throw new IOException("Invalid update confirmation record");
        }
        return receipt;
      }
    }

    private void write(Receipt receipt) throws IOException {
      Path parent = file.getParent();
      if (parent != null) Files.createDirectories(parent);
      Path temp = file.resolveSibling(file.getFileName() + ".next");
      try (FileOutputStream stream = new FileOutputStream(temp.toFile());
           DataOutputStream output = new DataOutputStream(stream)) {
        output.writeInt(VERSION);
        output.writeUTF(receipt.owner());
        output.writeUTF(receipt.uri());
        output.writeBoolean(receipt.opened());
        output.flush();
        stream.getFD().sync();
      }
      Files.move(temp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      syncParent();
      Receipt stored = read();
      if (stored == null || !receipt.owner().equals(stored.owner())
        || !receipt.uri().equals(stored.uri()) || receipt.opened() != stored.opened()) {
        throw new IOException("Update confirmation write not confirmed");
      }
    }

    private void syncParent() {
      Path parent = file.getParent();
      if (parent != null && Files.isDirectory(parent, LinkOption.NOFOLLOW_LINKS)) {
        try (FileChannel channel = FileChannel.open(parent, StandardOpenOption.READ)) {
          channel.force(true);
        } catch (IOException ignored) {}
      }
    }
  }
}
