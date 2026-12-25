// spec/os/agentService/lifecycle.md, "A hold is taken only with no child, blocks every start and is released only for its target or an ended attempt"; spec/os/agentService/lifecycle.md, "A failed agent's notice is on the alerts channel with the failure words, and a starting, running or stopping agent's on the status channel"; spec/os/agentService/health.md, "A probe is Ok only for a ready answer of the current launch"; spec/os/agentService/health.md, "The delay before restart attempt n is 1, 2, 4, 8, 16, 32 s and then 60 s"; spec/agent/host/launch.md, "Each boot failure has one exit code, and every code outside the table is a crash"
package ai.eliza.os.agent;

import java.io.BufferedReader;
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
import java.util.Properties;
import java.util.Set;

public final class LifecycleAdapter {
  private static final BigDecimal SAFE = BigDecimal.valueOf(9_007_199_254_740_991L);
  private static final String ACCOUNT = "account-a";

  private record Account(String userId, String organizationId) {
    static final Account NONE = new Account("", "");
    boolean named() { return !userId.isEmpty() && !organizationId.isEmpty(); }
    String key() { return named() ? userId + "\0" + organizationId : null; }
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
  private final Path fixtureFile;
  private final boolean traceMode;
  private AgentPolicy policy;
  private boolean reopening;
  private boolean holdSyncBlocked;
  private boolean failJournalWrite;
  private boolean failJournalSync;
  private boolean epochUnconfirmed;
  private ChannelPolicy channel = new ChannelPolicy();
  private HealthPolicy.HealthWatch watch = HealthPolicy.HealthWatch.FRESH;
  private Account activeAccount = Account.NONE;
  private long activeVersion;
  private Account launchedAccount = Account.NONE;
  private long readyEpoch;
  private long tokens;
  private int livePid;
  private long liveStartTime;

  private LifecycleAdapter(Path directory, boolean reopening, boolean traceMode) throws IOException {
    this.directory = directory;
    this.reopening = reopening;
    this.traceMode = traceMode;
    stagedHold = directory.resolve("hold.next");
    fixtureFile = directory.resolve("fixture.state");
    updateHold = new UpdateHoldFile(directory, path -> {
      if (holdSyncBlocked) throw new HoldSyncUnavailable();
      syncDirectory(path);
    });
    journal = new ChildJournal(directory.resolve("child"), new ChildJournal.Processes() {
      @Override public OptionalLong startTime(int pid) {
        return pid == livePid && liveStartTime > 0 ? OptionalLong.of(liveStartTime) : OptionalLong.empty();
      }
      @Override public void kill(int pid) {
        if (pid == livePid) { livePid = 0; liveStartTime = 0; }
      }
    }, path -> {
      if (failJournalSync) throw new IOException("The launch epoch directory sync failed");
      syncDirectory(path);
    });
    policy = reopening ? restoreSpecPolicy() : readPolicy(traceMode ? null : ACCOUNT);
  }

  private long reserveLaunch(long next) throws IOException {
    if (failJournalWrite) throw new IOException("The launch epoch write failed");
    long epoch = channel.firstOpenable(next);
    journal.reserveLaunch(epoch);
    return epoch;
  }

  private AgentPolicy readPolicy(String account) throws IOException {
    ChildJournal.LaunchState launch = journal.restoreLaunch();
    return new AgentPolicy(account, updateHold.held(), launch.epoch(), launch.staleEpoch(),
      journal.restoreCounters(), this::reserveLaunch, journal::saveCounters);
  }

  private AgentPolicy restoreSpecPolicy() throws IOException {
    Properties props = new Properties();
    if (Files.exists(fixtureFile)) {
      try (var in = Files.newInputStream(fixtureFile)) { props.load(in); }
    }
    holdSyncBlocked = Boolean.parseBoolean(props.getProperty("holdSyncBlocked", "false"));
    activeVersion = Long.parseLong(props.getProperty("activeVersion", "0"));
    readyEpoch = Long.parseLong(props.getProperty("readyEpoch", "0"));
    tokens = Long.parseLong(props.getProperty("tokens", "0"));
    activeAccount = new Account(props.getProperty("activeUser", ""), props.getProperty("activeOrg", ""));
    launchedAccount = new Account(props.getProperty("launchedUser", ""), props.getProperty("launchedOrg", ""));
    watch = HealthPolicy.HealthWatch.FRESH;
    epochUnconfirmed = false;
    ChildJournal.LaunchState launch = journal.restoreLaunch();
    AgentPolicy.UpdateTarget held;
    if (holdSyncBlocked) {
      long targetCode = Long.parseLong(props.getProperty("holdTargetCode", "0"));
      held = targetCode >= 1 ? artifactCode(targetCode) : null;
    } else {
      held = updateHold.held();
    }
    AgentPolicy restored = new AgentPolicy(null, held, launch.epoch(), launch.staleEpoch(),
      journal.restoreCounters(), this::reserveLaunch, journal::saveCounters);
    if (activeAccount.named()) restored.observeCredential(activeAccount.key(), activeVersion);
    else restored.step(new AgentPolicy.SignedOut());
    return restored;
  }

  private void saveFixture(AgentPolicy.State live) throws IOException {
    Properties props = new Properties();
    props.setProperty("holdSyncBlocked", Boolean.toString(holdSyncBlocked));
    props.setProperty("holdTargetCode", live.hold() == null ? "0" : Long.toString(live.hold().code()));
    props.setProperty("activeVersion", Long.toString(activeVersion));
    props.setProperty("readyEpoch", Long.toString(readyEpoch));
    props.setProperty("tokens", Long.toString(tokens));
    props.setProperty("activeUser", activeAccount.userId());
    props.setProperty("activeOrg", activeAccount.organizationId());
    props.setProperty("launchedUser", launchedAccount.userId());
    props.setProperty("launchedOrg", launchedAccount.organizationId());
    try (var out = Files.newOutputStream(fixtureFile)) { props.store(out, null); }
  }

  private static Path disposableDirectory() throws IOException {
    Path directory = Files.createTempDirectory("agent-lifecycle-");
    directory.toFile().deleteOnExit();
    for (String name : List.of("hold", "hold.next", "child", "child.epoch", "child.counters", "fixture.state"))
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
        failJournalWrite = false;
        failJournalSync = false;
        epochUnconfirmed = false;
        channel = new ChannelPolicy();
        watch = HealthPolicy.HealthWatch.FRESH;
        activeAccount = Account.NONE;
        activeVersion = 0;
        launchedAccount = Account.NONE;
        readyEpoch = 0;
        tokens = 0;
        livePid = 0;
        liveStartTime = 0;
        Files.deleteIfExists(directory.resolve("hold"));
        Files.deleteIfExists(directory.resolve("hold.next"));
        Files.deleteIfExists(directory.resolve("child"));
        Files.deleteIfExists(directory.resolve("child.epoch"));
        Files.deleteIfExists(directory.resolve("child.counters"));
        Files.deleteIfExists(fixtureFile);
        policy = readPolicy(traceMode ? null : ACCOUNT);
      }
      return "{\"state\":" + state(policy.state()) + ",\"out\":[]}";
    }
    boolean direct = request.containsKey("event");
    Object event = direct ? request.get("event") : request.get("raw");
    AgentPolicy.Step step;
    try {
      Map<String, Object> fields = object(event);
      step = traceMode ? handleSpecEvent(fields) : handleDirectEvent(fields, direct);
    }
    catch (IllegalArgumentException | ArithmeticException malformed) { step = new AgentPolicy.Step(false, policy.state(), List.of()); }
    return "{\"outcome\":\"" + (step.accepted() ? "accepted" : "refused") + "\",\"state\":" + state(step.state()) + ",\"out\":" + effects(step.effects()) + "}";
  }

  private AgentPolicy.Step handleDirectEvent(Map<String, Object> fields, boolean direct) throws IOException {
    return switch (text(fields.get("type"))) {
      case "holdWriteFailed" -> observeFailedAcquire(artifact(fields.get("target")), flag(fields.get("absenceConfirmed")));
      case "observeHoldGrant" -> observeHoldGrant(flag(fields.get("grantSaved")));
      case "processRestarted" -> prepareDirectRecreation(fields);
      case "releaseUpdateFailed" -> {
        AgentPolicy.ReleaseUpdate release = releaseEvent(fields, false);
        yield observeStagedWriteFailure(() -> updateHold.release(policy, release));
      }
      default -> applyDirect(decodeDirect(fields, direct));
    };
  }

  private AgentPolicy.Step handleSpecEvent(Map<String, Object> fields) throws IOException {
    String type = text(fields.get("type"));
    AgentPolicy.State live = policy.state();
    return switch (type) {
      case "start" -> {
        exactKeys(fields, "type");
        AgentPolicy.Step step = policy.step(new AgentPolicy.Start());
        if (step.accepted() && hasCheck(step.effects())) {
          watch = HealthPolicy.HealthWatch.FRESH;
          epochUnconfirmed = false;
        }
        yield step;
      }
      case "launchEpochWriteFailed" -> {
        exactKeys(fields, "type", "request", "syncUnconfirmed");
        yield handleLaunchEpochWriteFailed(object(fields.get("request")), flag(fields.get("syncUnconfirmed")));
      }
      case "reapStale" -> {
        exactKeys(fields, "type");
        if (live.staleEpoch() == 0) yield refused(live);
        journal.clear(live.staleEpoch());
        yield policy.step(new AgentPolicy.StaleChildReaped(live.staleEpoch()));
      }
      case "refuse" -> {
        exactKeys(fields, "type", "cause");
        AgentPolicy.Cause cause = named(AgentPolicy.Cause.values(), fields.get("cause"));
        if (live.phase() != AgentPolicy.Phase.CHECKING || live.staleEpoch() != 0 || cause == AgentPolicy.Cause.AGENT
            || (cause == AgentPolicy.Cause.CREDENTIAL && live.credentialHeld()))
          yield refused(live);
        if (cause == AgentPolicy.Cause.RUNTIME) yield policy.step(new AgentPolicy.FailUnclassified("a start check failed"));
        if (cause == AgentPolicy.Cause.STORAGE && !live.reaped()) policy.step(new AgentPolicy.ReapStale());
        yield policy.step(new AgentPolicy.Refuse(cause, "a start check refused"));
      }
      case "spawn" -> {
        exactKeys(fields, "type", "ok");
        boolean ok = flag(fields.get("ok"));
        if (live.phase() != AgentPolicy.Phase.CHECKING || live.staleEpoch() != 0 || !live.credentialHeld()) yield refused(live);
        if (!ok) yield policy.step(new AgentPolicy.SpawnFailed("the agent could not be spawned"));
        if (!live.reaped()) policy.step(new AgentPolicy.ReapStale());
        if (!policy.state().hookRan()) policy.step(new AgentPolicy.LaunchHook(false, ""));
        int pid = 100 + Math.toIntExact(live.epoch());
        livePid = pid;
        liveStartTime = 1_000L + live.epoch();
        journal.record(pid, live.epoch());
        AgentPolicy.Step step = policy.step(new AgentPolicy.Spawned());
        if (step.accepted()) launchedAccount = activeAccount;
        yield step;
      }
      case "observeReady" -> {
        exactKeys(fields, "type", "reply");
        HealthPolicy.ProbeReply reply = probeReply(fields.get("reply"));
        if (live.phase() != AgentPolicy.Phase.SPAWNED || HealthPolicy.classify(reply, live.epoch()) != HealthPolicy.Probe.OK)
          yield refused(live);
        AgentPolicy.Step step = policy.step(new AgentPolicy.ObserveReady(live.epoch()));
        if (step.accepted()) {
          readyEpoch = live.epoch();
          watch = HealthPolicy.HealthWatch.FRESH;
        }
        yield step;
      }
      case "readinessTimedOut" -> {
        exactKeys(fields, "type");
        yield policy.step(new AgentPolicy.ReadyTimeout());
      }
      case "stop" -> {
        exactKeys(fields, "type");
        yield policy.step(new AgentPolicy.Stop());
      }
      case "failUnclassified" -> {
        exactKeys(fields, "type");
        yield policy.step(new AgentPolicy.FailUnclassified("an unclassified failure"));
      }
      case "observeExit" -> {
        exactKeys(fields, "type", "code");
        int code = Math.toIntExact(whole(fields.get("code")));
        if (!childOwned(live)) yield refused(live);
        journal.clear(live.epoch());
        livePid = 0;
        liveStartTime = 0;
        AgentPolicy.Step step = policy.step(new AgentPolicy.ObserveExit(code));
        if (step.accepted() && hasCheck(step.effects())) {
          watch = HealthPolicy.HealthWatch.FRESH;
          epochUnconfirmed = false;
        }
        yield step;
      }
      case "processRestarted" -> {
        exactKeys(fields, "type");
        yield prepareSpecRecreation(false);
      }
      case "channelOpenedElsewhere" -> {
        exactKeys(fields, "type", "opened");
        long opened = whole(fields.get("opened"));
        if ((live.phase() != AgentPolicy.Phase.STOPPED && live.phase() != AgentPolicy.Phase.FAILED) || epochUnconfirmed
            || opened <= live.epoch() || !channel.open(opened, "elsewhere").allowed()) yield refused(live);
        channel.retire(opened);
        yield new AgentPolicy.Step(true, live, List.of());
      }
      case "processRestartedWithReservedEpoch" -> {
        exactKeys(fields, "type");
        if (!epochUnconfirmed) yield refused(live);
        yield prepareSpecRecreation(true);
      }
      case "observeHealth" -> {
        exactKeys(fields, "type", "observed");
        HealthPolicy.Observation observed = observation(fields.get("observed"));
        if (live.phase() != AgentPolicy.Phase.RUNNING
            || HealthPolicy.verdict(watch, observed, live.epoch()) != HealthPolicy.Verdict.KEEP_RUNNING)
          yield refused(live);
        watch = HealthPolicy.afterObservation(watch, observed, live.epoch());
        yield new AgentPolicy.Step(true, live, List.of());
      }
      case "restartUnhealthy" -> {
        exactKeys(fields, "type", "observed");
        HealthPolicy.Observation observed = observation(fields.get("observed"));
        if (live.phase() != AgentPolicy.Phase.RUNNING
            || HealthPolicy.verdict(watch, observed, live.epoch()) != HealthPolicy.Verdict.RESTART)
          yield refused(live);
        watch = HealthPolicy.HealthWatch.FRESH;
        yield policy.step(new AgentPolicy.RestartUnhealthy());
      }
      case "stableRun" -> {
        exactKeys(fields, "type");
        yield policy.step(new AgentPolicy.StableReset());
      }
      case "credentialArrived" -> {
        exactKeys(fields, "type", "version", "account");
        long version = whole(fields.get("version"));
        Account account = readAccount(fields.get("account"));
        if (live.credentialHeld() || version <= live.credentialVersion() || !account.named()) yield refused(live);
        AgentPolicy.Step step = policy.observeCredential(account.key(), version);
        if (step.accepted()) {
          activeAccount = account;
          activeVersion = version;
          if (hasCheck(step.effects())) {
            watch = HealthPolicy.HealthWatch.FRESH;
            epochUnconfirmed = false;
          }
        }
        yield step;
      }
      case "credentialWithdrawn" -> {
        exactKeys(fields, "type");
        AgentPolicy.Step step = policy.step(new AgentPolicy.SignedOut());
        if (step.accepted()) {
          activeAccount = Account.NONE;
          activeVersion = 0;
        }
        yield step;
      }
      case "accountChanged" -> {
        exactKeys(fields, "type", "version", "account");
        long version = whole(fields.get("version"));
        Account account = readAccount(fields.get("account"));
        if (!live.credentialHeld() || !account.named() || account.equals(activeAccount) || version <= live.credentialVersion())
          yield refused(live);
        AgentPolicy.Step step = policy.observeCredential(account.key(), version);
        if (step.accepted()) {
          activeAccount = account;
          activeVersion = version;
        }
        yield step;
      }
      case "brokerReplaced" -> {
        exactKeys(fields, "type");
        yield policy.step(new AgentPolicy.BrokerReplaced());
      }
      case "credentialReplaced" -> {
        exactKeys(fields, "type", "version");
        long version = whole(fields.get("version"));
        if (!live.credentialHeld() || version <= live.credentialVersion()) yield refused(live);
        AgentPolicy.Step step = policy.observeCredential(activeAccount.key(), version);
        if (step.accepted()) activeVersion = version;
        yield step;
      }
      case "reviewRecovery" -> {
        exactKeys(fields, "type", "focused");
        boolean focused = flag(fields.get("focused"));
        if (!focused || live.phase() != AgentPolicy.Phase.FAILED || live.failure() != AgentPolicy.Cause.STORAGE
            || live.staleEpoch() != 0 || (live.recovery() != null && live.recovery().archiving()))
          yield refused(live);
        tokens++;
        yield policy.step(new AgentPolicy.ReviewRecovery(true, Long.toString(tokens)));
      }
      case "archiveRecovery" -> {
        exactKeys(fields, "type", "token");
        long tok = whole(fields.get("token"));
        yield policy.step(new AgentPolicy.ArchiveRecovery(new AgentPolicy.RecoveryToken(live.epoch(), Long.toString(tok))));
      }
      case "archiveFinished" -> {
        exactKeys(fields, "type", "token", "archiveSucceeded");
        long tok = whole(fields.get("token"));
        yield policy.step(new AgentPolicy.ArchiveFinished(new AgentPolicy.RecoveryToken(live.epoch(), Long.toString(tok)), flag(fields.get("archiveSucceeded"))));
      }
      case "holdForUpdate" -> {
        exactKeys(fields, "type", "target");
        yield updateHold.acquire(policy, journal, artifact(fields.get("target")));
      }
      case "holdWriteFailed" -> {
        exactKeys(fields, "type", "target", "absenceConfirmed");
        yield observeFailedAcquire(artifact(fields.get("target")), flag(fields.get("absenceConfirmed")));
      }
      case "observeHoldGrant" -> {
        exactKeys(fields, "type", "grantSaved");
        yield observeHoldGrant(flag(fields.get("grantSaved")));
      }
      case "releaseUpdate" -> {
        exactKeys(fields, "type", "result");
        yield releaseHold(releaseEvent(fields, false));
      }
      case "releaseUpdateFailed" -> {
        exactKeys(fields, "type", "result");
        AgentPolicy.ReleaseUpdate release = releaseEvent(fields, false);
        yield observeStagedWriteFailure(() -> updateHold.release(policy, release));
      }
      default -> throw new IllegalArgumentException("not an event of the agent service");
    };
  }

  private AgentPolicy.Step handleLaunchEpochWriteFailed(Map<String, Object> request, boolean syncUnconfirmed) throws IOException {
    AgentPolicy.State live = policy.state();
    String tag = text(request.get("tag"));
    AgentPolicy.Event inner;
    Account nextAccount = null;
    boolean clearsChild = false;
    switch (tag) {
      case "StartRequested" -> {
        exactKeys(request, "tag");
        boolean storageFailed = live.phase() == AgentPolicy.Phase.FAILED && live.failure() == AgentPolicy.Cause.STORAGE;
        if (live.hold() != null || storageFailed
            || (live.phase() != AgentPolicy.Phase.STOPPED && live.phase() != AgentPolicy.Phase.FAILED))
          return refused(live);
        inner = new AgentPolicy.Start();
      }
      case "ExitObserved" -> {
        exactKeys(request, "tag", "code");
        int code = Math.toIntExact(whole(request.get("code")));
        if (!childOwned(live)) return refused(live);
        boolean wouldCheck = switch (live.phase()) {
          case SPAWNED -> AgentPolicy.exitClass(code) != AgentPolicy.ExitClass.CONFIG && AgentPolicy.exitClass(code) != AgentPolicy.ExitClass.STORAGE;
          case RUNNING -> true;
          case STOPPING -> live.afterExit() == AgentPolicy.AfterExit.START || live.afterExit() == AgentPolicy.AfterExit.RESTART;
          default -> false;
        };
        if (!wouldCheck) return refused(live);
        inner = new AgentPolicy.ObserveExit(code);
        clearsChild = true;
      }
      case "CredentialObserved" -> {
        exactKeys(request, "tag", "version", "account");
        long version = whole(request.get("version"));
        Account account = readAccount(request.get("account"));
        if (live.credentialHeld() || version <= live.credentialVersion() || !account.named()
            || live.phase() != AgentPolicy.Phase.FAILED || live.failure() != AgentPolicy.Cause.CREDENTIAL || live.hold() != null)
          return refused(live);
        inner = live.observedCredential(account.key(), version);
        nextAccount = account;
      }
      default -> throw new IllegalArgumentException("not a launch request");
    }
    if (clearsChild) {
      journal.clear(live.epoch());
      livePid = 0;
      liveStartTime = 0;
    }
    failJournalWrite = !syncUnconfirmed;
    failJournalSync = syncUnconfirmed;
    try {
      AgentPolicy.Step step = policy.step(inner);
      if (!step.accepted()) return step;
      if (inner instanceof AgentPolicy.CredentialArrived arrived) {
        activeAccount = nextAccount;
        activeVersion = arrived.version();
      }
      epochUnconfirmed = epochUnconfirmed || syncUnconfirmed;
      return new AgentPolicy.Step(true, step.state(), List.of());
    } finally {
      failJournalWrite = false;
      failJournalSync = false;
    }
  }

  private AgentPolicy.Step prepareSpecRecreation(boolean keepReservedEpoch) throws IOException {
    AgentPolicy.State live = policy.state();
    if (!keepReservedEpoch && epochUnconfirmed) {
      Path epochFile = directory.resolve("child.epoch");
      Files.writeString(epochFile, live.epoch() + "\n", StandardCharsets.US_ASCII);
      Path childFile = directory.resolve("child");
      if (Files.exists(childFile)) {
        String[] parts = Files.readString(childFile, StandardCharsets.US_ASCII).trim().split(" ");
        if (parts.length == 3 && "0".equals(parts[1]) && Long.parseLong(parts[0]) > live.epoch())
          Files.writeString(childFile, live.epoch() + " 0 -1\n", StandardCharsets.US_ASCII);
      }
      syncDirectory(directory);
    }
    saveFixture(live);
    return new AgentPolicy.Step(true, live, List.of());
  }

  private AgentPolicy.Step prepareDirectRecreation(Map<String, Object> event) throws IOException {
    AgentPolicy.State live = policy.state();
    if (event.size() != 1 || holdSyncBlocked || live.child() || live.credentialHeld() || live.credentialVersion() != 0
        || live.attempt() != 0 || live.delivered() != 0)
      return refused(live);
    ChildJournal.LaunchState saved = journal.restoreLaunch();
    if (saved.staleEpoch() != 0) return refused(live);
    if (saved.epoch() != live.epoch() || !Objects.equals(updateHold.held(), live.hold()))
      throw new IOException("The saved lifecycle facts differ from the live policy");
    return new AgentPolicy.Step(true, live, List.of());
  }

  private static AgentPolicy.Step refused(AgentPolicy.State state) {
    return new AgentPolicy.Step(false, state, List.of());
  }

  private static boolean childOwned(AgentPolicy.State s) {
    return s.phase() == AgentPolicy.Phase.SPAWNED || s.phase() == AgentPolicy.Phase.RUNNING || s.phase() == AgentPolicy.Phase.STOPPING;
  }

  private static boolean hasCheck(List<AgentPolicy.Effect> effects) {
    for (AgentPolicy.Effect effect : effects) if (effect instanceof AgentPolicy.Check) return true;
    return false;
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
    if (!holdSyncBlocked || live.phase() != AgentPolicy.Phase.STOPPED || live.hold() == null)
      return refused(live);
    if (!grantSaved) {
      if (!traceMode) return refused(live);
      holdSyncBlocked = false;
      Files.deleteIfExists(directory.resolve("hold"));
      syncDirectory(directory);
      return policy.step(new AgentPolicy.ReleaseUpdate(0, null, true));
    }
    holdSyncBlocked = false;
    boolean confirmed = false;
    try {
      if (!live.hold().equals(updateHold.held())) throw new IOException("The saved grant differs from the fenced target");
      confirmed = true;
      return new AgentPolicy.Step(true, live, List.of());
    } finally {
      holdSyncBlocked = !confirmed;
    }
  }

  private AgentPolicy.Step applyDirect(AgentPolicy.Event event) throws IOException {
    if (event instanceof AgentPolicy.HoldForUpdate hold) return updateHold.acquire(policy, journal, hold.target());
    if (event instanceof AgentPolicy.ReleaseUpdate release) return releaseHold(release);
    return policy.step(event);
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

  private AgentPolicy.Event decodeDirect(Map<String, Object> event, boolean direct) {
    return switch (text(event.get("type"))) {
      case "start" -> new AgentPolicy.Start();
      case "stop" -> new AgentPolicy.Stop();
      case "reapStale" -> new AgentPolicy.ReapStale();
      case "launchHook" -> new AgentPolicy.LaunchHook(flag(event.get("refused")), "the launch hook refused");
      case "refuse" -> new AgentPolicy.Refuse(named(AgentPolicy.Cause.values(), event.get("cause")), "a start check refused");
      case "spawn" -> spawnDirectEvent(event, direct);
      case "spawnFailed" -> new AgentPolicy.SpawnFailed("the agent could not be spawned");
      case "observeReady" -> readyDirectEvent(event, direct);
      case "readinessTimedOut" -> new AgentPolicy.ReadyTimeout();
      case "timeout" -> {
        if (!direct) throw new IllegalArgumentException("not an event of the agent service");
        yield new AgentPolicy.ReadyTimeout();
      }
      case "observeExit" -> new AgentPolicy.ObserveExit(Math.toIntExact(whole(event.get("code"))));
      case "failUnclassified" -> new AgentPolicy.FailUnclassified("an unclassified failure");
      case "restartUnhealthy" -> new AgentPolicy.RestartUnhealthy();
      case "stableReset" -> new AgentPolicy.StableReset();
      case "credentialArrived" -> new AgentPolicy.CredentialArrived(whole(event.get("version")));
      case "credentialReplaced" -> new AgentPolicy.CredentialReplaced(whole(event.get("version")));
      case "signedOut" -> new AgentPolicy.SignedOut();
      case "credentialExpired" -> new AgentPolicy.CredentialExpired();
      case "accountChanged" -> new AgentPolicy.AccountChanged(text(event.get("account")));
      case "brokerReplaced" -> new AgentPolicy.BrokerReplaced();
      case "reviewRecovery" -> new AgentPolicy.ReviewRecovery(flag(event.get("focused")), event.containsKey("nonce") ? text(event.get("nonce")) : "review");
      case "archiveRecovery" -> new AgentPolicy.ArchiveRecovery(readToken(event.get("token")));
      case "archiveFinished" -> new AgentPolicy.ArchiveFinished(readToken(event.get("token")), flag(event.get("archiveSucceeded")));
      case "holdForUpdate" -> new AgentPolicy.HoldForUpdate(direct && !event.containsKey("target")
        ? new AgentPolicy.UpdateTarget(whole(event.get("targetCode")), text(event.get("targetDigest"))) : artifact(event.get("target")));
      case "releaseUpdate" -> releaseEvent(event, direct);
      default -> throw new IllegalArgumentException("not an event of the agent service");
    };
  }

  private static AgentPolicy.UpdateTarget artifact(Object value) {
    return artifactCode(whole(value));
  }

  private static AgentPolicy.UpdateTarget artifactCode(long code) {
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
      case "AttemptEnded" -> {
        exactKeys(result, "tag");
        yield new AgentPolicy.ReleaseUpdate(0, null, true);
      }
      case "Installed" -> {
        exactKeys(result, "tag", "artifact");
        AgentPolicy.UpdateTarget installed = artifact(result.get("artifact"));
        yield new AgentPolicy.ReleaseUpdate(installed.code(), installed.digest(), false);
      }
      default -> throw new IllegalArgumentException("not an update outcome");
    };
  }

  private AgentPolicy.Event spawnDirectEvent(Map<String, Object> event, boolean direct) {
    if ((direct && !event.containsKey("ok")) || flag(event.get("ok"))) return new AgentPolicy.Spawned();
    AgentPolicy.State state = policy.state();
    if (!state.reaped() || !state.hookRan()) throw new IllegalArgumentException("the launch prechecks did not complete");
    return new AgentPolicy.SpawnFailed("the agent could not be spawned");
  }

  private AgentPolicy.ObserveReady readyDirectEvent(Map<String, Object> event, boolean direct) {
    if (direct && !event.containsKey("reply")) return new AgentPolicy.ObserveReady(whole(event.get("epoch")));
    HealthPolicy.ProbeReply reply = probeReply(event.get("reply"));
    if (HealthPolicy.classify(reply, policy.state().epoch()) == HealthPolicy.Probe.OK && reply instanceof HealthPolicy.Answered answered)
      return new AgentPolicy.ObserveReady(answered.body().epoch());
    throw new IllegalArgumentException("the current launch did not report readiness");
  }

  private static HealthPolicy.ProbeReply probeReply(Object value) {
    Map<String, Object> wire = object(value);
    return switch (text(wire.get("tag"))) {
      case "Answered" -> {
        exactKeys(wire, "tag", "status", "body");
        yield new HealthPolicy.Answered(Math.toIntExact(whole(wire.get("status"))), healthBody(wire.get("body")));
      }
      case "Unanswered" -> {
        exactKeys(wire, "tag", "childAlive", "socketAccepts");
        yield new HealthPolicy.Unanswered(flag(wire.get("childAlive")), flag(wire.get("socketAccepts")));
      }
      default -> throw new IllegalArgumentException("not a probe reply");
    };
  }

  private static HealthPolicy.HealthBody healthBody(Object value) {
    Map<String, Object> body = object(value);
    return switch (text(body.get("tag"))) {
      case "Unparsed" -> {
        exactKeys(body, "tag");
        yield null;
      }
      case "Parsed" -> {
        exactKeys(body, "tag", "ready", "runtime", "agentState", "epoch");
        yield new HealthPolicy.HealthBody(flag(body.get("ready")), text(body.get("runtime")),
          text(body.get("agentState")), whole(body.get("epoch")));
      }
      default -> throw new IllegalArgumentException("not a health body");
    };
  }

  private static HealthPolicy.Observation observation(Object value) {
    Map<String, Object> wire = object(value);
    return switch (text(wire.get("tag"))) {
      case "Probed" -> {
        exactKeys(wire, "tag", "reply");
        yield new HealthPolicy.Probed(probeReply(wire.get("reply")));
      }
      case "ConnectChecked" -> {
        exactKeys(wire, "tag", "refused", "child");
        yield new HealthPolicy.ConnectChecked(flag(wire.get("refused")), journaledChild(wire.get("child")));
      }
      default -> throw new IllegalArgumentException("not a health observation");
    };
  }

  private static HealthPolicy.JournaledChild journaledChild(Object value) {
    Map<String, Object> wire = object(value);
    return switch (text(wire.get("tag"))) {
      case "NoJournal" -> {
        exactKeys(wire, "tag");
        yield null;
      }
      case "Journaled" -> {
        exactKeys(wire, "tag", "childEpoch", "alive");
        yield new HealthPolicy.JournaledChild(whole(wire.get("childEpoch")), flag(wire.get("alive")));
      }
      default -> throw new IllegalArgumentException("not a journaled child");
    };
  }

  private static Account readAccount(Object value) {
    Map<String, Object> wire = object(value);
    exactKeys(wire, "userId", "organizationId");
    return new Account(text(wire.get("userId")), text(wire.get("organizationId")));
  }

  private static void exactKeys(Map<String, Object> map, String... expected) {
    if (!map.keySet().containsAll(Set.of(expected)))
      throw new IllegalArgumentException("missing keys");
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
    String base = "{\"phase\":" + phase + ",\"notice\":" + quote(notice) + ",\"epoch\":" + s.epoch() + ",\"attempt\":" + s.attempt() + ",\"child\":" + s.child()
      + ",\"reaped\":" + s.reaped() + ",\"hookRan\":" + s.hookRan() + ",\"credentialHeld\":" + s.credentialHeld()
      + ",\"credentialVersion\":" + s.credentialVersion() + ",\"delivered\":" + s.delivered() + ",\"account\":" + quote(s.account())
      + ",\"afterExit\":" + afterExit + ",\"hold\":" + hold(s.hold()) + ",\"recovery\":" + recovery;
    if (!traceMode) return base + "}";
    return base
      + ",\"staleEpoch\":" + s.staleEpoch()
      + ",\"readyEpoch\":" + readyEpoch
      + ",\"activeAccount\":" + accountJson(activeAccount)
      + ",\"launchedAccount\":" + accountJson(launchedAccount)
      + ",\"watch\":{\"strikes\":" + watch.strikes() + ",\"busyTicks\":" + watch.busyTicks() + ",\"refusals\":" + watch.refusals() + "}"
      + ",\"tokens\":" + tokens
      + ",\"channelLast\":" + channel.lastEpoch()
      + ",\"epochUnconfirmed\":" + epochUnconfirmed + "}";
  }

  private static String accountJson(Account account) {
    return "{\"userId\":" + quote(account.userId()) + ",\"organizationId\":" + quote(account.organizationId()) + "}";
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
