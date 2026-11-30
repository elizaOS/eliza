// spec/os/agentService/lifecycle.md, "A hold is taken only with no child, blocks every start and is released only for its target or an ended attempt"; spec/os/agentService/lifecycle.md, "A failed agent's notice is on the alerts channel with the failure words, and a starting, running or stopping agent's on the status channel"; spec/os/agentService/health.md, "A probe is Ok only for a ready answer of the current launch"; spec/os/agentService/health.md, "The delay before restart attempt n is 1, 2, 4, 8, 16, 32 s and then 60 s"; spec/agent/host/launch.md, "Each boot failure has one exit code, and every code outside the table is a crash"
package ai.eliza.os.agent;

import java.io.BufferedReader;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.math.BigDecimal;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.OptionalLong;

public final class LifecycleAdapter {
  private static final BigDecimal SAFE = BigDecimal.valueOf(9_007_199_254_740_991L);
  private static final String ACCOUNT = "account-a";

  private record Account(String userId, String organizationId) {
    static final Account NONE = new Account("", "");
    boolean named() { return !userId.isEmpty() && !organizationId.isEmpty(); }
    String encoded() { return userId + "\0" + organizationId; }
  }

  private static final class HoldSyncUnavailable extends IOException {
    HoldSyncUnavailable() { super("The update hold directory sync is unavailable"); }
  }

  @FunctionalInterface
  private interface HoldStep {
    AgentPolicy.Step run() throws IOException;
  }

  private final UpdateHoldFile updateHold;
  private final ChildJournal journal;
  private final Path directory;
  private final Path stagedHold;
  private final Path sidecar;
  private final boolean specMode;
  private AgentPolicy policy;
  private boolean reopening;
  private boolean holdSyncBlocked;
  private boolean failNextEpochReservation;
  private boolean failNextEpochSyncUnconfirmed;
  private boolean epochUnconfirmed;
  private long readyEpoch;
  private long newestVersion;
  private int reviewTokens;
  private Account currentAccount = Account.NONE;
  private Account launchedAccount = Account.NONE;
  private HealthPolicy.HealthWatch watch = HealthPolicy.HealthWatch.FRESH;

  private LifecycleAdapter(Path directory, boolean reopening, boolean specMode) throws IOException {
    this.directory = directory;
    this.reopening = reopening;
    this.specMode = specMode;
    stagedHold = directory.resolve("hold.next");
    sidecar = directory.resolve("adapter.state");
    updateHold = new UpdateHoldFile(directory, path -> {
      if (holdSyncBlocked) throw new HoldSyncUnavailable();
      syncDirectory(path);
    });
    journal = new ChildJournal(directory.resolve("child"), new ChildJournal.Processes() {
      @Override public OptionalLong startTime(int pid) { return OptionalLong.empty(); }
      @Override public void kill(int pid) {}
    }, LifecycleAdapter::syncDirectory);
    policy = readPolicy(reopening);
  }

  private void reserveEpoch(long epoch) throws IOException {
    if (failNextEpochReservation) {
      if (failNextEpochSyncUnconfirmed) epochUnconfirmed = true;
      throw new IOException("The agent launch epoch write failed");
    }
    journal.reserveLaunch(epoch);
  }

  private AgentPolicy readPolicy(boolean restore) throws IOException {
    if (!restore) {
      resetSidecar();
      ChildJournal.LaunchState launch = journal.restoreLaunch();
      return new AgentPolicy(specMode ? null : ACCOUNT, updateHold.held(), launch.epoch(), launch.staleEpoch(), this::reserveEpoch);
    }
    boolean savedHoldBlocked = false;
    int savedAttempt = 0;
    boolean savedCredentialHeld = false;
    long savedCredentialVersion = 0;
    long savedDelivered = 0;
    if (Files.isRegularFile(sidecar)) {
      try (DataInputStream in = new DataInputStream(Files.newInputStream(sidecar))) {
        readyEpoch = in.readLong();
        newestVersion = in.readLong();
        reviewTokens = in.readInt();
        savedHoldBlocked = in.readBoolean();
        epochUnconfirmed = in.readBoolean();
        savedAttempt = in.readInt();
        savedCredentialHeld = in.readBoolean();
        savedCredentialVersion = in.readLong();
        savedDelivered = in.readLong();
        currentAccount = new Account(in.readUTF(), in.readUTF());
        launchedAccount = new Account(in.readUTF(), in.readUTF());
      }
    }
    watch = HealthPolicy.HealthWatch.FRESH;
    holdSyncBlocked = false;
    AgentPolicy.UpdateTarget held = updateHold.held();
    holdSyncBlocked = savedHoldBlocked;
    ChildJournal.LaunchState launch = journal.restoreLaunch();
    String acct = currentAccount.named() ? currentAccount.encoded() : null;
    return new AgentPolicy(acct, held, launch.epoch(), launch.staleEpoch(), savedAttempt, savedCredentialHeld, savedCredentialVersion, savedDelivered, this::reserveEpoch);
  }

  private void saveSidecar(AgentPolicy.State live) throws IOException {
    try (DataOutputStream out = new DataOutputStream(Files.newOutputStream(sidecar))) {
      out.writeLong(readyEpoch);
      out.writeLong(newestVersion);
      out.writeInt(reviewTokens);
      out.writeBoolean(holdSyncBlocked);
      out.writeBoolean(epochUnconfirmed);
      out.writeInt(live.attempt());
      out.writeBoolean(live.credentialHeld());
      out.writeLong(live.credentialVersion());
      out.writeLong(live.delivered());
      out.writeUTF(currentAccount.userId());
      out.writeUTF(currentAccount.organizationId());
      out.writeUTF(launchedAccount.userId());
      out.writeUTF(launchedAccount.organizationId());
    }
  }

  private void resetSidecar() throws IOException {
    holdSyncBlocked = false;
    failNextEpochReservation = false;
    failNextEpochSyncUnconfirmed = false;
    epochUnconfirmed = false;
    readyEpoch = 0;
    newestVersion = 0;
    reviewTokens = 0;
    currentAccount = Account.NONE;
    launchedAccount = Account.NONE;
    watch = HealthPolicy.HealthWatch.FRESH;
    Files.deleteIfExists(sidecar);
  }

  private static Path disposableDirectory() throws IOException {
    Path directory = Files.createTempDirectory("agent-lifecycle-");
    directory.toFile().deleteOnExit();
    for (String name : List.of("hold", "hold.next", "child", "child.epoch", "adapter.state"))
      directory.resolve(name).toFile().deleteOnExit();
    return directory;
  }

  private static void syncDirectory(Path path) throws IOException {
    try (var channel = FileChannel.open(path, StandardOpenOption.READ)) { channel.force(true); }
  }

  public static void main(String[] args) throws Exception {
    LifecycleAdapter adapter;
    if (args.length == 0) adapter = new LifecycleAdapter(disposableDirectory(), false, false);
    else if (args.length == 2 && List.of("fresh", "reopen").contains(args[1]))
      adapter = new LifecycleAdapter(Path.of(args[0]), "reopen".equals(args[1]), true);
    else throw new IllegalArgumentException("Expected a fixture directory and mode");
    BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    PrintStream output = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    for (String line; (line = input.readLine()) != null;) {
      if (line.isBlank()) continue;
      try { output.println(adapter.answer(line)); }
      catch (IOException | RuntimeException failure) { output.println("{\"error\":" + quote(String.valueOf(failure)) + "}"); }
    }
  }

  private String answer(String line) throws IOException {
    Map<String, Object> request = object(RouteGate.Json.parse(line));
    if (!request.containsKey("event") && !request.containsKey("raw")) {
      if (reopening) reopening = false;
      else {
        holdSyncBlocked = false;
        if (updateHold.held() != null) updateHold.save(null);
        Files.deleteIfExists(directory.resolve("child"));
        Files.deleteIfExists(directory.resolve("child.epoch"));
        policy = readPolicy(false);
      }
      return "{\"state\":" + state(policy.state()) + ",\"out\":[]}";
    }
    boolean direct = request.containsKey("event");
    Object event = direct ? request.get("event") : request.get("raw");
    AgentPolicy.Step step;
    try {
      Map<String, Object> fields = object(event);
      step = dispatch(fields, direct);
    }
    catch (IllegalArgumentException | ArithmeticException malformed) { step = new AgentPolicy.Step(false, policy.state(), List.of()); }
    return "{\"outcome\":\"" + (step.accepted() ? "accepted" : "refused") + "\",\"state\":" + state(step.state()) + ",\"out\":" + effects(step.effects()) + "}";
  }

  private AgentPolicy.Step dispatch(Map<String, Object> fields, boolean direct) throws IOException {
    String type = text(fields.get("type"));
    return switch (type) {
      case "holdWriteFailed" -> observeFailedAcquire(artifact(fields.get("target")), flag(fields.get("absenceConfirmed")));
      case "observeHoldGrant" -> observeHoldGrant(flag(fields.get("grantSaved")));
      case "processRestarted" -> prepareRecreation(false);
      case "processRestartedWithReservedEpoch" -> prepareRecreation(true);
      case "releaseUpdateFailed" -> {
        AgentPolicy.ReleaseUpdate release = releaseEvent(fields, direct);
        yield observeStagedWriteFailure(() -> updateHold.release(policy, release));
      }
      case "launchEpochWriteFailed" -> launchEpochWriteFailed(fields);
      case "reapStale" -> specMode ? specReapStale() : policy.step(new AgentPolicy.ReapStale());
      case "refuse" -> specMode ? specRefuse(fields) : policy.step(new AgentPolicy.Refuse(named(AgentPolicy.Cause.values(), fields.get("cause")), "a start check refused"));
      case "spawn" -> specMode ? specSpawn(fields) : policy.step(spawnEvent(fields, direct));
      case "observeReady" -> observeReady(fields, direct);
      case "observeExit" -> observeExit(Math.toIntExact(whole(fields.get("code"))));
      case "observeHealth" -> observeHealth(fields);
      case "restartUnhealthy" -> specMode ? specRestartUnhealthy(fields) : policy.step(new AgentPolicy.RestartUnhealthy());
      case "stableRun" -> policy.step(new AgentPolicy.StableReset());
      case "credentialArrived" -> specMode ? specCredentialArrived(fields) : policy.step(new AgentPolicy.CredentialArrived(whole(fields.get("version"))));
      case "credentialWithdrawn" -> policy.step(new AgentPolicy.SignedOut());
      case "accountChanged" -> specMode ? specAccountChanged(fields) : policy.step(new AgentPolicy.AccountChanged(text(fields.get("account"))));
      case "credentialReplaced" -> specMode ? specCredentialReplaced(fields) : policy.step(new AgentPolicy.CredentialReplaced(whole(fields.get("version"))));
      case "reviewRecovery" -> specMode ? specReviewRecovery(fields) : policy.step(new AgentPolicy.ReviewRecovery(flag(fields.get("focused")), fields.containsKey("nonce") ? text(fields.get("nonce")) : "review"));
      case "archiveRecovery" -> specMode ? specArchiveRecovery(fields) : policy.step(new AgentPolicy.ArchiveRecovery(readToken(fields.get("token"))));
      case "archiveFinished" -> specMode ? specArchiveFinished(fields) : policy.step(new AgentPolicy.ArchiveFinished(readToken(fields.get("token")), flag(fields.get("archiveSucceeded"))));
      default -> apply(decode(fields, direct));
    };
  }

  private AgentPolicy.Step specReapStale() throws IOException {
    AgentPolicy.State live = policy.state();
    if (live.staleEpoch() == 0) return new AgentPolicy.Step(false, live, List.of());
    journal.clear(live.staleEpoch());
    return policy.step(new AgentPolicy.StaleChildReaped(live.staleEpoch()));
  }

  private AgentPolicy.Step specRefuse(Map<String, Object> fields) {
    AgentPolicy.Cause cause = named(AgentPolicy.Cause.values(), fields.get("cause"));
    AgentPolicy.State live = policy.state();
    if (live.phase() != AgentPolicy.Phase.CHECKING || live.staleEpoch() != 0 || cause == AgentPolicy.Cause.AGENT
        || (cause == AgentPolicy.Cause.CREDENTIAL && live.credentialHeld()))
      return new AgentPolicy.Step(false, live, List.of());
    if (cause == AgentPolicy.Cause.RUNTIME) return policy.step(new AgentPolicy.FailUnclassified("start check refused"));
    if (cause == AgentPolicy.Cause.STORAGE && !live.reaped()) policy.step(new AgentPolicy.ReapStale());
    return policy.step(new AgentPolicy.Refuse(cause, "a start check refused"));
  }

  private AgentPolicy.Step specSpawn(Map<String, Object> fields) throws IOException {
    boolean ok = flag(fields.get("ok"));
    AgentPolicy.State live = policy.state();
    if (live.phase() != AgentPolicy.Phase.CHECKING || live.staleEpoch() != 0 || !live.credentialHeld())
      return new AgentPolicy.Step(false, live, List.of());
    if (!live.reaped()) policy.step(new AgentPolicy.ReapStale());
    if (!policy.state().hookRan()) policy.step(new AgentPolicy.LaunchHook(false, ""));
    AgentPolicy.Step result = policy.step(ok ? new AgentPolicy.Spawned() : new AgentPolicy.SpawnFailed("the agent could not be spawned"));
    if (result.accepted() && ok) {
      journal.record(1, result.state().epoch());
      launchedAccount = currentAccount;
    }
    return result;
  }

  private AgentPolicy.Step observeReady(Map<String, Object> fields, boolean direct) {
    AgentPolicy.ObserveReady ready = readyEvent(fields, direct);
    AgentPolicy.Step result = policy.step(ready);
    if (result.accepted()) {
      readyEpoch = result.state().epoch();
      watch = HealthPolicy.HealthWatch.FRESH;
    }
    return result;
  }

  private AgentPolicy.Step observeExit(int code) throws IOException {
    AgentPolicy.State before = policy.state();
    if (!childOwned(before)) return new AgentPolicy.Step(false, before, List.of());
    AgentPolicy.Step result = policy.step(new AgentPolicy.ObserveExit(code));
    if (result.accepted()) {
      if (specMode) journal.clear(before.epoch());
      if (result.state().epoch() != before.epoch()) {
        watch = HealthPolicy.HealthWatch.FRESH;
        epochUnconfirmed = false;
      }
    }
    return result;
  }

  private AgentPolicy.Step observeHealth(Map<String, Object> fields) {
    HealthPolicy.Observation observed = readObservation(fields.get("observed"));
    AgentPolicy.State live = policy.state();
    if (live.phase() != AgentPolicy.Phase.RUNNING || HealthPolicy.verdict(watch, observed, live.epoch()) != HealthPolicy.Verdict.KEEP_RUNNING)
      return new AgentPolicy.Step(false, live, List.of());
    watch = HealthPolicy.afterObservation(watch, observed, live.epoch());
    return new AgentPolicy.Step(true, live, List.of());
  }

  private AgentPolicy.Step specRestartUnhealthy(Map<String, Object> fields) {
    HealthPolicy.Observation observed = readObservation(fields.get("observed"));
    AgentPolicy.State live = policy.state();
    if (live.phase() != AgentPolicy.Phase.RUNNING || HealthPolicy.verdict(watch, observed, live.epoch()) != HealthPolicy.Verdict.RESTART)
      return new AgentPolicy.Step(false, live, List.of());
    watch = HealthPolicy.HealthWatch.FRESH;
    return policy.step(new AgentPolicy.RestartUnhealthy());
  }

  private AgentPolicy.Step specCredentialArrived(Map<String, Object> fields) {
    long version = whole(fields.get("version"));
    Account account = readAccount(fields.get("account"));
    AgentPolicy.State before = policy.state();
    if (before.credentialHeld() || version <= newestVersion || !account.named())
      return new AgentPolicy.Step(false, before, List.of());
    AgentPolicy.Step result = policy.step(new AgentPolicy.CredentialArrived(version, account.encoded()));
    if (result.accepted()) {
      currentAccount = account;
      newestVersion = version;
      if (result.state().epoch() != before.epoch()) {
        watch = HealthPolicy.HealthWatch.FRESH;
        epochUnconfirmed = false;
      }
    }
    return result;
  }

  private AgentPolicy.Step specAccountChanged(Map<String, Object> fields) {
    long version = whole(fields.get("version"));
    Account account = readAccount(fields.get("account"));
    AgentPolicy.State before = policy.state();
    if (!before.credentialHeld() || !account.named() || account.equals(currentAccount) || version <= newestVersion)
      return new AgentPolicy.Step(false, before, List.of());
    AgentPolicy.Step result = policy.step(new AgentPolicy.AccountChanged(account.encoded(), version));
    if (result.accepted()) {
      currentAccount = account;
      newestVersion = version;
    }
    return result;
  }

  private AgentPolicy.Step specCredentialReplaced(Map<String, Object> fields) {
    long version = whole(fields.get("version"));
    AgentPolicy.State before = policy.state();
    if (!before.credentialHeld() || version <= newestVersion)
      return new AgentPolicy.Step(false, before, List.of());
    AgentPolicy.Step result = policy.step(new AgentPolicy.CredentialReplaced(version));
    if (result.accepted()) newestVersion = version;
    return result;
  }

  private AgentPolicy.Step specReviewRecovery(Map<String, Object> fields) {
    boolean focused = flag(fields.get("focused"));
    AgentPolicy.Step result = policy.step(new AgentPolicy.ReviewRecovery(focused, String.valueOf(reviewTokens + 1)));
    if (result.accepted()) reviewTokens++;
    return new AgentPolicy.Step(result.accepted(), result.state(), List.of());
  }

  private AgentPolicy.Step specArchiveRecovery(Map<String, Object> fields) {
    long tok = whole(fields.get("token"));
    AgentPolicy.State live = policy.state();
    if (tok <= 0 || live.recovery() == null || !String.valueOf(tok).equals(live.recovery().token().nonce()))
      return new AgentPolicy.Step(false, live, List.of());
    return policy.step(new AgentPolicy.ArchiveRecovery(live.recovery().token()));
  }

  private AgentPolicy.Step specArchiveFinished(Map<String, Object> fields) {
    long tok = whole(fields.get("token"));
    boolean ok = flag(fields.get("archiveSucceeded"));
    AgentPolicy.State live = policy.state();
    if (tok <= 0 || live.recovery() == null || !String.valueOf(tok).equals(live.recovery().token().nonce()))
      return new AgentPolicy.Step(false, live, List.of());
    return policy.step(new AgentPolicy.ArchiveFinished(live.recovery().token(), ok));
  }

  private AgentPolicy.Step launchEpochWriteFailed(Map<String, Object> fields) throws IOException {
    Map<String, Object> req = object(fields.get("request"));
    boolean syncUnconfirmed = flag(fields.get("syncUnconfirmed"));
    String tag = text(req.get("tag"));
    AgentPolicy.State before = policy.state();
    failNextEpochReservation = true;
    failNextEpochSyncUnconfirmed = syncUnconfirmed;
    try {
      return switch (tag) {
        case "StartRequested" -> {
          boolean wouldCheck = before.hold() == null
            && (before.phase() == AgentPolicy.Phase.STOPPED
              || (before.phase() == AgentPolicy.Phase.FAILED && before.failure() != AgentPolicy.Cause.STORAGE));
          yield wouldCheck ? policy.step(new AgentPolicy.Start()) : new AgentPolicy.Step(false, before, List.of());
        }
        case "ExitObserved" -> {
          int code = Math.toIntExact(whole(req.get("code")));
          boolean wouldCheck = switch (before.phase()) {
            case SPAWNED -> AgentPolicy.exitClass(code) != AgentPolicy.ExitClass.CONFIG && AgentPolicy.exitClass(code) != AgentPolicy.ExitClass.STORAGE;
            case RUNNING -> true;
            case STOPPING -> before.afterExit() == AgentPolicy.AfterExit.START || before.afterExit() == AgentPolicy.AfterExit.RESTART;
            case STOPPED, CHECKING, FAILED -> false;
          };
          if (!wouldCheck) yield new AgentPolicy.Step(false, before, List.of());
          AgentPolicy.Step result = policy.step(new AgentPolicy.ObserveExit(code));
          if (result.accepted()) journal.clear(before.epoch());
          yield result;
        }
        case "CredentialObserved" -> {
          long version = whole(req.get("version"));
          Account account = readAccount(req.get("account"));
          boolean wouldCheck = !before.credentialHeld() && version > newestVersion && account.named()
            && before.phase() == AgentPolicy.Phase.FAILED && before.failure() == AgentPolicy.Cause.CREDENTIAL && before.hold() == null;
          if (!wouldCheck) yield new AgentPolicy.Step(false, before, List.of());
          AgentPolicy.Step result = policy.step(new AgentPolicy.CredentialArrived(version, account.encoded()));
          if (result.accepted()) {
            currentAccount = account;
            newestVersion = version;
          }
          yield result;
        }
        default -> throw new IllegalArgumentException("unknown launch request " + tag);
      };
    } finally {
      failNextEpochReservation = false;
      failNextEpochSyncUnconfirmed = false;
    }
  }

  private AgentPolicy.Step prepareRecreation(boolean withReservedEpoch) throws IOException {
    AgentPolicy.State live = policy.state();
    if (withReservedEpoch) {
      if (!epochUnconfirmed) return new AgentPolicy.Step(false, live, List.of());
      journal.reserveLaunch(live.epoch() + 1);
    }
    epochUnconfirmed = false;
    watch = HealthPolicy.HealthWatch.FRESH;
    saveSidecar(live);
    return new AgentPolicy.Step(true, live, List.of());
  }

  private AgentPolicy.Step observeStagedWriteFailure(HoldStep step) throws IOException {
    Files.createDirectory(stagedHold);
    try {
      AgentPolicy.Step result = step.run();
      if (result.accepted()) throw new IOException("The blocked hold write unexpectedly succeeded");
      return result;
    } catch (FileNotFoundException failed) {
      return new AgentPolicy.Step(true, policy.state(), List.of());
    } finally {
      Files.delete(stagedHold);
    }
  }

  private AgentPolicy.Step observeFailedAcquire(AgentPolicy.UpdateTarget target, boolean absenceConfirmed) throws IOException {
    if (absenceConfirmed) {
      AgentPolicy.Step result = observeStagedWriteFailure(() -> updateHold.acquire(policy, journal, target));
      if (result.accepted() && (result.state().hold() != null || updateHold.held() != null))
        throw new IOException("The blocked hold write did not leave a confirmed absence");
      return result;
    }
    boolean wasBlocked = holdSyncBlocked;
    holdSyncBlocked = true;
    boolean retained = false;
    try {
      AgentPolicy.Step result = updateHold.acquire(policy, journal, target);
      if (result.accepted()) throw new IOException("The unsynced hold write unexpectedly succeeded");
      return result;
    } catch (HoldSyncUnavailable failed) {
      AgentPolicy.State live = policy.state();
      if (!target.equals(live.hold())) throw new IOException("The unsynced hold write did not retain its target", failed);
      retained = true;
      return new AgentPolicy.Step(true, live, List.of());
    } finally {
      holdSyncBlocked = wasBlocked || retained;
    }
  }

  private AgentPolicy.Step observeHoldGrant(boolean grantSaved) throws IOException {
    AgentPolicy.State live = policy.state();
    if (!holdSyncBlocked || (live.phase() != AgentPolicy.Phase.STOPPED && live.phase() != AgentPolicy.Phase.FAILED) || live.hold() == null)
      return new AgentPolicy.Step(false, live, List.of());
    holdSyncBlocked = false;
    if (!grantSaved) {
      updateHold.save(null);
      return policy.step(new AgentPolicy.ReleaseUpdate(0, null, true));
    }
    boolean confirmed = false;
    try {
      if (!live.hold().equals(updateHold.held())) throw new IOException("The saved grant differs from the fenced target");
      confirmed = true;
      return new AgentPolicy.Step(true, live, List.of());
    } finally {
      holdSyncBlocked = !confirmed;
    }
  }

  private AgentPolicy.Step apply(AgentPolicy.Event event) throws IOException {
    if (event instanceof AgentPolicy.HoldForUpdate hold) return updateHold.acquire(policy, journal, hold.target());
    if (event instanceof AgentPolicy.ReleaseUpdate release) return releaseHold(release);
    AgentPolicy.State before = policy.state();
    AgentPolicy.Step result = policy.step(event);
    if (result.accepted() && result.state().epoch() != before.epoch()) {
      watch = HealthPolicy.HealthWatch.FRESH;
      epochUnconfirmed = false;
    }
    return result;
  }

  private AgentPolicy.Step releaseHold(AgentPolicy.ReleaseUpdate release) throws IOException {
    if (!holdSyncBlocked || !policy.canReleaseUpdate(release)) return updateHold.release(policy, release);
    holdSyncBlocked = false;
    boolean released = false;
    try {
      AgentPolicy.Step result = updateHold.release(policy, release);
      released = result.accepted();
      return result;
    } finally {
      holdSyncBlocked = !released;
    }
  }

  private AgentPolicy.Event decode(Map<String, Object> event, boolean direct) {
    return switch (text(event.get("type"))) {
      case "start" -> new AgentPolicy.Start();
      case "stop" -> new AgentPolicy.Stop();
      case "launchHook" -> new AgentPolicy.LaunchHook(flag(event.get("refused")), "the launch hook refused");
      case "spawnFailed" -> new AgentPolicy.SpawnFailed("the agent could not be spawned");
      case "readinessTimedOut" -> new AgentPolicy.ReadyTimeout();
      case "timeout" -> {
        if (!direct) throw new IllegalArgumentException("not an event of the agent service");
        yield new AgentPolicy.ReadyTimeout();
      }
      case "failUnclassified" -> new AgentPolicy.FailUnclassified("an unclassified failure");
      case "stableReset" -> new AgentPolicy.StableReset();
      case "signedOut" -> new AgentPolicy.SignedOut();
      case "credentialExpired" -> new AgentPolicy.CredentialExpired();
      case "brokerReplaced" -> new AgentPolicy.BrokerReplaced();
      case "holdForUpdate" -> new AgentPolicy.HoldForUpdate(direct && !event.containsKey("target")
        ? new AgentPolicy.UpdateTarget(whole(event.get("targetCode")), text(event.get("targetDigest"))) : artifact(event.get("target")));
      case "releaseUpdate" -> releaseEvent(event, direct);
      default -> throw new IllegalArgumentException("not an event of the agent service");
    };
  }

  private static boolean childOwned(AgentPolicy.State s) {
    return s.phase() == AgentPolicy.Phase.SPAWNED || s.phase() == AgentPolicy.Phase.RUNNING || s.phase() == AgentPolicy.Phase.STOPPING;
  }

  private static AgentPolicy.UpdateTarget artifact(Object value) {
    long code = whole(value);
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(("artifact:" + code).getBytes(StandardCharsets.UTF_8));
      return new AgentPolicy.UpdateTarget(code, HexFormat.of().formatHex(digest));
    } catch (NoSuchAlgorithmException missing) { throw new IllegalStateException(missing); }
  }

  private static AgentPolicy.ReleaseUpdate releaseEvent(Map<String, Object> event, boolean direct) {
    if (direct && !event.containsKey("result"))
      return new AgentPolicy.ReleaseUpdate(whole(event.get("installedCode")), text(event.get("installedDigest")), flag(event.get("attemptEnded")));
    Map<String, Object> result = object(event.get("result"));
    return switch (text(result.get("tag"))) {
      case "AttemptEnded" -> new AgentPolicy.ReleaseUpdate(0, null, true);
      case "Installed" -> {
        AgentPolicy.UpdateTarget installed = artifact(result.get("artifact"));
        yield new AgentPolicy.ReleaseUpdate(installed.code(), installed.digest(), false);
      }
      default -> throw new IllegalArgumentException("not an update outcome");
    };
  }

  private AgentPolicy.Event spawnEvent(Map<String, Object> event, boolean direct) {
    if ((direct && !event.containsKey("ok")) || flag(event.get("ok"))) return new AgentPolicy.Spawned();
    AgentPolicy.State state = policy.state();
    if (!state.reaped() || !state.hookRan()) throw new IllegalArgumentException("the launch prechecks did not complete");
    return new AgentPolicy.SpawnFailed("the agent could not be spawned");
  }

  private AgentPolicy.ObserveReady readyEvent(Map<String, Object> event, boolean direct) {
    if (direct && !event.containsKey("reply")) return new AgentPolicy.ObserveReady(whole(event.get("epoch")));
    HealthPolicy.ProbeReply reply = readReply(event.get("reply"));
    if (HealthPolicy.classify(reply, policy.state().epoch()) == HealthPolicy.Probe.OK && reply instanceof HealthPolicy.Answered answered)
      return new AgentPolicy.ObserveReady(answered.body().epoch());
    throw new IllegalArgumentException("the current launch did not report readiness");
  }

  private static HealthPolicy.ProbeReply readReply(Object value) {
    Map<String, Object> wire = object(value);
    return switch (text(wire.get("tag"))) {
      case "Answered" -> new HealthPolicy.Answered(Math.toIntExact(whole(wire.get("status"))), healthBody(wire.get("body")));
      case "Unanswered" -> new HealthPolicy.Unanswered(flag(wire.get("childAlive")), flag(wire.get("socketAccepts")));
      default -> throw new IllegalArgumentException("not a probe reply");
    };
  }

  private static HealthPolicy.HealthBody healthBody(Object value) {
    Map<String, Object> body = object(value);
    return switch (text(body.get("tag"))) {
      case "Unparsed" -> null;
      case "Parsed" -> new HealthPolicy.HealthBody(flag(body.get("ready")), text(body.get("runtime")),
        text(body.get("agentState")), whole(body.get("epoch")));
      default -> throw new IllegalArgumentException("not a health body");
    };
  }

  private static HealthPolicy.Observation readObservation(Object value) {
    Map<String, Object> wire = object(value);
    return switch (text(wire.get("tag"))) {
      case "Probed" -> new HealthPolicy.Probed(readReply(wire.get("reply")));
      case "ConnectChecked" -> {
        boolean refused = flag(wire.get("refused"));
        Map<String, Object> child = object(wire.get("child"));
        HealthPolicy.JournaledChild journaled = switch (text(child.get("tag"))) {
          case "NoJournal" -> null;
          case "Journaled" -> new HealthPolicy.JournaledChild(whole(child.get("childEpoch")), flag(child.get("alive")));
          default -> throw new IllegalArgumentException("not a journaled child");
        };
        yield new HealthPolicy.ConnectChecked(refused, journaled);
      }
      default -> throw new IllegalArgumentException("not a health observation");
    };
  }

  private static Account readAccount(Object value) {
    Map<String, Object> wire = object(value);
    return new Account(text(wire.get("userId")), text(wire.get("organizationId")));
  }

  private String specState(AgentPolicy.State s) throws IOException {
    String phase = switch (s.phase()) {
      case STOPPED -> "{\"tag\":\"Stopped\"}";
      case CHECKING -> "{\"tag\":\"Starting\",\"step\":\"Checking\"}";
      case SPAWNED -> "{\"tag\":\"Starting\",\"step\":\"Spawned\"}";
      case RUNNING -> "{\"tag\":\"Running\"}";
      case STOPPING -> {
        String onExit = switch (s.afterExit()) {
          case STOP -> "ToStopped";
          case START -> "ToStart";
          case RESTART -> "ToRestart";
          case FAIL -> "ToCredentialFailure";
        };
        yield "{\"tag\":\"Stopping\",\"onExit\":" + quote(onExit) + "}";
      }
      case FAILED -> "{\"tag\":\"Failed\",\"cause\":" + quote(tag(s.failure())) + "}";
    };
    String child = childOwned(s)
      ? "{\"tag\":\"Owned\",\"ownedEpoch\":" + s.epoch() + "}"
      : s.staleEpoch() != 0
        ? "{\"tag\":\"Stale\",\"staleEpoch\":" + s.staleEpoch() + "}"
        : "{\"tag\":\"NoChild\"}";
    String key = s.credentialHeld()
      ? "{\"tag\":\"Key\",\"version\":" + s.credentialVersion() + ",\"account\":" + accountJson(currentAccount) + "}"
      : "{\"tag\":\"NoKey\"}";
    String review = s.recovery() == null
      ? "{\"tag\":\"NoReview\"}"
      : "{\"tag\":" + quote(s.recovery().archiving() ? "Archiving" : "Reviewed")
        + ",\"token\":" + Long.parseLong(s.recovery().token().nonce())
        + ",\"reviewEpoch\":" + s.recovery().token().epoch() + "}";
    String specHold = specHold(s.hold());
    String watchJson = "{\"strikes\":" + watch.strikes() + ",\"busyTicks\":" + watch.busyTicks() + ",\"refusals\":" + watch.refusals() + "}";
    return "{\"phase\":" + phase + ",\"epoch\":" + s.epoch() + ",\"attempt\":" + s.attempt()
      + ",\"child\":" + child + ",\"readyEpoch\":" + readyEpoch + ",\"key\":" + key
      + ",\"newestVersion\":" + newestVersion + ",\"delivered\":" + s.delivered()
      + ",\"launched\":" + accountJson(launchedAccount) + ",\"watch\":" + watchJson
      + ",\"review\":" + review + ",\"tokens\":" + reviewTokens
      + ",\"hold\":" + specHold + ",\"epochUnconfirmed\":" + epochUnconfirmed + "}";
  }

  private static String accountJson(Account account) {
    return "{\"userId\":" + quote(account.userId()) + ",\"organizationId\":" + quote(account.organizationId()) + "}";
  }

  private String specHold(AgentPolicy.UpdateTarget target) throws IOException {
    try {
      AgentPolicy.UpdateTarget saved = updateHold.held();
      if (!Objects.equals(saved, target)) throw new IOException("The persisted update hold differs from the policy");
      return saved == null ? "{\"tag\":\"NotHeld\"}" : "{\"tag\":\"HeldFor\",\"target\":" + saved.code() + "}";
    } catch (HoldSyncUnavailable failed) {
      if (target == null) throw failed;
      return "{\"tag\":\"UnconfirmedHold\",\"pendingTarget\":" + target.code() + "}";
    }
  }

  private String state(AgentPolicy.State s) throws IOException {
    String phase = switch (s.phase()) {
      case STOPPED -> "{\"tag\":\"Stopped\"}";
      case CHECKING -> "{\"tag\":\"Starting\",\"stage\":\"Checking\"}";
      case SPAWNED -> "{\"tag\":\"Starting\",\"stage\":\"Spawned\"}";
      case RUNNING -> "{\"tag\":\"Running\"}";
      case STOPPING -> "{\"tag\":\"Stopping\"}";
      case FAILED -> "{\"tag\":\"Failed\",\"cause\":" + quote(tag(s.failure())) + "}";
    };
    String afterExit = s.afterExit() == AgentPolicy.AfterExit.FAIL
      ? "{\"tag\":\"Fail\",\"cause\":" + quote(tag(s.afterExitCause())) + "}"
      : "{\"tag\":" + quote(tag(s.afterExit())) + "}";
    String recovery = s.recovery() == null ? "{\"tag\":\"NoReview\"}"
      : "{\"tag\":\"" + (s.recovery().archiving() ? "Archiving" : "Reviewing") + "\",\"token\":" + token(s.recovery().token()) + "}";
    String notice = switch (s.notice()) {
      case NONE -> "NoNotice";
      case STATUS -> "StatusChannel";
      case ALERTS -> "AlertsChannel";
    };
    String extra = specMode ? ",\"specState\":" + specState(s) : "";
    return "{\"phase\":" + phase + ",\"notice\":" + quote(notice) + ",\"epoch\":" + s.epoch() + ",\"attempt\":" + s.attempt() + ",\"child\":" + s.child()
      + ",\"reaped\":" + s.reaped() + ",\"hookRan\":" + s.hookRan() + ",\"credentialHeld\":" + s.credentialHeld()
      + ",\"credentialVersion\":" + s.credentialVersion() + ",\"delivered\":" + s.delivered() + ",\"account\":" + quote(s.account())
      + ",\"afterExit\":" + afterExit + ",\"hold\":" + hold(s.hold()) + ",\"recovery\":" + recovery + extra + "}";
  }

  private String hold(AgentPolicy.UpdateTarget target) throws IOException {
    try {
      AgentPolicy.UpdateTarget saved = updateHold.held();
      if (!Objects.equals(saved, target)) throw new IOException("The persisted update hold differs from the policy");
      return saved == null ? "{\"tag\":\"NotHeld\"}" : holdTarget("Held", saved);
    } catch (HoldSyncUnavailable failed) {
      if (target == null) throw failed;
      return holdTarget("Unconfirmed", target);
    }
  }

  private static String holdTarget(String tag, AgentPolicy.UpdateTarget target) {
    return "{\"tag\":" + quote(tag) + ",\"targetCode\":" + target.code() + ",\"targetDigest\":" + quote(target.digest()) + "}";
  }

  private static String effects(List<AgentPolicy.Effect> effects) {
    List<String> written = new ArrayList<>();
    for (AgentPolicy.Effect effect : effects) {
      if (effect instanceof AgentPolicy.Check check)
        written.add("{\"tag\":\"Check\",\"epoch\":" + check.epoch() + ",\"account\":" + quote(check.account()) + ",\"delayMs\":" + check.delayMs() + "}");
      else if (effect instanceof AgentPolicy.Kill kill)
        written.add("{\"tag\":\"Kill\",\"epoch\":" + kill.epoch() + "}");
      else if (effect instanceof AgentPolicy.PushCredential push)
        written.add("{\"tag\":\"PushCredential\",\"epoch\":" + push.epoch() + ",\"version\":" + push.version() + "}");
      else if (effect instanceof AgentPolicy.RecoveryReview review)
        written.add("{\"tag\":\"RecoveryReview\",\"token\":" + token(review.token()) + "}");
      else if (effect instanceof AgentPolicy.Archive archive)
        written.add("{\"tag\":\"Archive\",\"token\":" + token(archive.token()) + ",\"account\":" + quote(archive.account()) + "}");
    }
    return "[" + String.join(",", written) + "]";
  }

  private static AgentPolicy.RecoveryToken readToken(Object value) {
    Map<String, Object> token = object(value);
    return new AgentPolicy.RecoveryToken(whole(token.get("epoch")), text(token.get("nonce")));
  }

  private static String token(AgentPolicy.RecoveryToken token) {
    return "{\"epoch\":" + token.epoch() + ",\"nonce\":" + quote(token.nonce()) + "}";
  }

  private static String tag(Enum<?> value) {
    StringBuilder out = new StringBuilder();
    for (String word : value.name().split("_")) out.append(word.charAt(0)).append(word.substring(1).toLowerCase(Locale.ROOT));
    return out.toString();
  }

  private static <E extends Enum<E>> E named(E[] values, Object value) {
    String wanted = text(value);
    for (E candidate : values) if (tag(candidate).equals(wanted)) return candidate;
    throw new IllegalArgumentException("unknown name " + wanted);
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> object(Object value) {
    if (value instanceof Map<?, ?> map) return (Map<String, Object>) map;
    throw new IllegalArgumentException("expected an object");
  }

  private static String text(Object value) {
    if (value instanceof String text) return text;
    throw new IllegalArgumentException("expected text");
  }

  private static boolean flag(Object value) {
    if (value instanceof Boolean flag) return flag;
    throw new IllegalArgumentException("expected a boolean");
  }

  private static long whole(Object value) {
    if (!(value instanceof BigDecimal number) || number.stripTrailingZeros().scale() > 0 || number.abs().compareTo(SAFE) > 0)
      throw new IllegalArgumentException("expected a safe whole number");
    return number.longValueExact();
  }

  private static String quote(String text) {
    if (text == null) return "null";
    StringBuilder out = new StringBuilder("\"");
    for (int at = 0; at < text.length(); at++) {
      char c = text.charAt(at);
      switch (c) {
        case '"' -> out.append("\\\"");
        case '\\' -> out.append("\\\\");
        case '\n' -> out.append("\\n");
        case '\r' -> out.append("\\r");
        case '\t' -> out.append("\\t");
        default -> {
          if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
          else out.append(c);
        }
      }
    }
    return out.append('"').toString();
  }
}
