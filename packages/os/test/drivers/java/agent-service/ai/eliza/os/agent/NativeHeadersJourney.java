// spec/os/agentService/channel.md, "Only the device headers and client id the runtime client carries cross the channel"; spec/os/agentService/channel.md, "Story: Ask the agent only on the routes my app allows"; spec/os/agentService/channel.md, "Story: Stream a reply and stop it"
package ai.eliza.os.agent;

import ai.eliza.os.agent.AgentSocketClient.Link;
import ai.eliza.os.agent.ChannelPolicy.CallerKind;
import ai.eliza.os.agent.ChannelPolicy.OutcomeKind;
import ai.eliza.os.agent.RouteGate.Delivery;
import ai.eliza.os.agent.RouteGate.Group;
import ai.eliza.os.agent.RouteGate.Method;
import ai.eliza.os.agent.RouteGate.Piece;
import ai.eliza.os.agent.RouteGate.Route;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Sends native calls through a real AgentChannel and AgentSocketClient to an in-memory agent socket, and prints one
 * JSON line per observation: which headers reached the socket frame, and which calls were refused before any I/O.
 */
public final class NativeHeadersJourney {
  private NativeHeadersJourney() {}

  private static final String ROOT_TOKEN = "root-token-for-the-journey";
  private static final String PROPOSALS = "/api/device-actions/proposals";
  private static final String KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  private interface JsonWork<T> { T get() throws JSONException; }

  private static <T> T json(JsonWork<T> work) {
    try { return work.get(); } catch (JSONException invalid) { throw new IllegalStateException(invalid); }
  }

  private static void emit(String step, Object value) {
    System.out.println(json(() -> new JSONObject().put("step", step).put("value", value == null ? JSONObject.NULL : value)));
  }

  /** The agent's side of the socket: records each request frame and answers it as the transport does. */
  private static final class Agent implements AgentSocketClient.Connector {
    final List<JSONObject> frames = new CopyOnWriteArrayList<>();

    @Override public Link connect(Path socket) {
      ByteArrayOutputStream written = new ByteArrayOutputStream();
      return new Link() {
        @Override public InputStream input() {
          return new InputStream() {
            private byte[] answer;
            private int at;
            @Override public int read() {
              if (answer == null) answer = answer(written);
              return at < answer.length ? answer[at++] & 0xff : -1;
            }
          };
        }
        @Override public OutputStream output() { return written; }
        @Override public void close() { }
      };
    }

    private byte[] answer(ByteArrayOutputStream written) {
      String line = new String(written.toByteArray(), StandardCharsets.UTF_8).trim();
      JSONObject frame = json(() -> new JSONObject(line));
      frames.add(frame);
      String id = frame.optString("id");
      String text = json(() -> "http_request_stream".equals(frame.getString("method"))
        ? new JSONObject().put("id", id).put("stream", "response").put("status", 200).put("headers", new JSONObject()) + "\n"
          + new JSONObject().put("id", id).put("stream", "complete") + "\n"
        : new JSONObject().put("id", id).put("ok", true).put("result", new JSONObject().put("status", 201).put("headers", new JSONObject()).put("body", "{}")) + "\n");
      return text.getBytes(StandardCharsets.UTF_8);
    }

    JSONObject last() { return frames.isEmpty() ? null : frames.get(frames.size() - 1); }
  }

  private static List<Group> nativeRoutes() {
    List<Piece> path = List.of(new Piece("api"), new Piece("device-actions"), new Piece("proposals"));
    return List.of(new Group(List.of(List.of("api", "device-actions")), "", List.of(
      new Route(Method.POST, Delivery.BUFFERED, path, List.of(), null),
      new Route(Method.POST, Delivery.STREAMED, path, List.of(), null))));
  }

  private static void wallet(AgentChannel channel, ChannelPolicy policy, Agent agent) throws Exception {
    var routes = List.of(new Group(List.of(List.of("api", "wallet")), "",
      List.of("native-export", "native-import-preview", "native-import-finish").stream().map(operation ->
        new Route(Method.POST, Delivery.BUFFERED, List.of(new Piece("api"), new Piece("wallet"), new Piece(operation)), List.of(), 1024L)).toList()));
    policy.loadRoutes(CallerKind.RENDERER, routes);
    policy.loadRoutes(CallerKind.NATIVE, routes);
    byte[] fixtureKey = new byte[32];
    Arrays.fill(fixtureKey, (byte) 7);
    String frameKey = Base64.getUrlEncoder().withoutPadding().encodeToString(fixtureKey);
    WalletExportRequest.Owner owner = new WalletExportRequest.Owner(3, new AgentCredentials.Account("owner-user", "owner-org"));
    WalletExportRequest.Target target = WalletExportRequest.Target.parse("evm", "0x" + "A".repeat(40));
    byte[] request = WalletExportRequest.authorize(owner, target, frameKey, UUID.fromString("b9faa1ab-338f-49f4-a9b4-3615880a290f"), 20_000);
    int before = agent.frames.size();
    emit("wallet-renderer", answered(channel.request(CallerKind.RENDERER, "POST", ChannelPolicy.WALLET_EXPORT_PATH, request)));
    emit("wallet-renderer-frames", agent.frames.size() - before);
    emit("wallet-native", answered(channel.request(CallerKind.NATIVE, "POST", ChannelPolicy.WALLET_EXPORT_PATH, request)));
    emit("wallet-native-proof", proof(agent));
    String evm = "0x" + "01".repeat(32);
    java.util.StringJoiner solanaBytes = new java.util.StringJoiner(", ", " \t[\n  ", "\r\n]\t ");
    for (int seedByte = 0; seedByte < 32; seedByte++) solanaBytes.add(Integer.toString(seedByte));
    for (byte publicByte : java.util.HexFormat.of().parseHex("03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8"))
      solanaBytes.add(Integer.toString(Byte.toUnsignedInt(publicByte)));
    UUID requestId = UUID.fromString("b9faa1ab-338f-49f4-a9b4-3615880a290f");
    for (var entry : Map.of(WalletExportRequest.Family.EVM, evm, WalletExportRequest.Family.SOLANA, solanaBytes.toString()).entrySet()) {
      WalletExportRequest.Family family = entry.getKey();
      String input = entry.getValue();
      String digest = WalletImportRequest.digest(input);
      byte[] preview = WalletImportRequest.preview(owner, family, input, digest, frameKey, requestId, 20_000);
      int frames = agent.frames.size();
      emit("import-" + family.wire + "-renderer-preview",
        answered(channel.request(CallerKind.RENDERER, "POST", ChannelPolicy.WALLET_IMPORT_PREVIEW_PATH, preview)));
      emit("import-" + family.wire + "-renderer-preview-frames", agent.frames.size() - frames);
      emit("import-" + family.wire + "-native-preview",
        answered(channel.request(CallerKind.NATIVE, "POST", ChannelPolicy.WALLET_IMPORT_PREVIEW_PATH, preview)));
      emit("import-" + family.wire + "-native-digest", digest);
      emit("import-" + family.wire + "-native-proof", proof(agent));
    }
    var checked = new WalletImportRequest.Preview("675a4305-9f43-4a99-9078-36b76e52dea5", target,
      WalletImportRequest.digest(evm), 30_000);
    for (var operation : WalletImportRequest.Action.values()) {
      String action = operation.wire;
      byte[] finish = WalletImportRequest.finish(owner, checked, operation, frameKey, requestId, 20_000);
      int frames = agent.frames.size();
      emit("import-" + action + "-renderer",
        answered(channel.request(CallerKind.RENDERER, "POST", ChannelPolicy.WALLET_IMPORT_FINISH_PATH, finish)));
      emit("import-" + action + "-renderer-frames", agent.frames.size() - frames);
      emit("import-" + action + "-native",
        answered(channel.request(CallerKind.NATIVE, "POST", ChannelPolicy.WALLET_IMPORT_FINISH_PATH, finish)));
      emit("import-" + action + "-proof", proof(agent));
    }
    emit("import-old-launch-retired", channel.retire(channel.policy().servingEpoch()));
    byte[] staleRecovery = WalletImportRequest.finish(owner, checked, WalletImportRequest.Action.RECOVER, frameKey, requestId, 20_000);
    int whileUnavailable = agent.frames.size();
    emit("import-between-launches",
      answered(channel.request(CallerKind.NATIVE, "POST", ChannelPolicy.WALLET_IMPORT_FINISH_PATH, staleRecovery)));
    emit("import-between-launches-frames", agent.frames.size() - whileUnavailable);
    long nextEpoch = 4;
    String nextToken = "restarted-token-for-the-journey";
    emit("import-new-launch-opened", channel.open(nextEpoch, nextToken, Path.of("agent-restarted.sock")));
    Arrays.fill(fixtureKey, (byte) 9);
    String nextKey = Base64.getUrlEncoder().withoutPadding().encodeToString(fixtureKey);
    var nextOwner = new WalletExportRequest.Owner(nextEpoch, owner.account());
    byte[] recover = WalletImportRequest.finish(nextOwner, checked, WalletImportRequest.Action.RECOVER, nextKey,
      UUID.fromString("e88f197d-179d-4aff-88d5-fc02b9bd765b"), 50_000);
    int beforeRecovery = agent.frames.size();
    emit("import-restart-renderer",
      answered(channel.request(CallerKind.RENDERER, "POST", ChannelPolicy.WALLET_IMPORT_FINISH_PATH, recover)));
    emit("import-restart-native",
      answered(channel.request(CallerKind.NATIVE, "POST", ChannelPolicy.WALLET_IMPORT_FINISH_PATH, recover)));
    emit("import-restart-frames", agent.frames.size() - beforeRecovery);
    emit("import-restart-token", headersOf(agent.last()) instanceof JSONObject headers ? headers.opt("authorization") : null);
    emit("import-restart-body", walletBody(agent));
  }

  private static Object proof(Agent agent) {
    return json(() -> walletBody(agent).getString("proof"));
  }

  private static void scheduledMessagesReview(AgentChannel channel, ChannelPolicy policy, Agent agent, byte[] body) {
    var paths = Map.of("prepare", ChannelPolicy.MESSAGES_REVIEW_PREPARE_PATH, "commit", ChannelPolicy.MESSAGES_REVIEW_PATH);
    var routes = List.of(new Group(List.of(List.of("api", "host")), "", paths.values().stream().map(path ->
      new Route(Method.POST, Delivery.BUFFERED,
        Arrays.stream(path.substring(1).split("/")).map(Piece::new).toList(), List.of(), 4096L)).toList()));
    policy.loadRoutes(CallerKind.RENDERER, routes);
    for (var entry : paths.entrySet()) {
      int before = agent.frames.size();
      String step = "messages-" + entry.getKey();
      emit(step + "-renderer", answered(channel.request(CallerKind.RENDERER, "POST", entry.getValue(), body)));
      emit(step + "-renderer-frames", agent.frames.size() - before);
    }
    policy.loadRoutes(CallerKind.NATIVE, routes);
    paths.forEach((operation, path) -> emit("messages-" + operation + "-native", answered(channel.request(CallerKind.NATIVE, "POST", path, body))));
  }

  private static JSONObject walletBody(Agent agent) {
    return json(() -> {
      byte[] wire = Base64.getDecoder().decode(agent.last().getJSONObject("payload").getString("bodyBase64"));
      return new JSONObject(new String(wire, StandardCharsets.UTF_8));
    });
  }

  private static Object headersOf(JSONObject frame) {
    return frame == null ? null : json(() -> frame.getJSONObject("payload").getJSONObject("headers"));
  }

  private static Object answered(CompletableFuture<AgentChannel.Response> pending) {
    try {
      return pending.get(10, TimeUnit.SECONDS).status();
    } catch (ExecutionException failed) {
      return failed.getCause() instanceof AgentChannel.Unanswered unanswered && unanswered.outcome().kind() == OutcomeKind.FAILED
        ? unanswered.outcome().code().name() : String.valueOf(failed.getCause());
    } catch (Exception unexpected) {
      return String.valueOf(unexpected);
    }
  }

  private static Object streamed(AgentChannel channel, Map<String, ?> headers) throws InterruptedException {
    CompletableFuture<String> ended = new CompletableFuture<>();
    channel.requestStream(CallerKind.NATIVE, "POST", PROPOSALS, "{}".getBytes(StandardCharsets.UTF_8), headers, new AgentChannel.Listener() {
      @Override public void head(String id, long index, int status, Map<String, String> head) { }
      @Override public void chunk(String id, long index, byte[] data) { }
      @Override public void event(String id, long index, JSONObject event) { }
      @Override public void settled(String id, ChannelPolicy.Outcome outcome, byte[] body) {
        ended.complete(outcome.kind() == OutcomeKind.FAILED ? outcome.code().name() : outcome.kind().name());
      }
    });
    try { return ended.get(10, TimeUnit.SECONDS); } catch (ExecutionException | java.util.concurrent.TimeoutException unexpected) { return String.valueOf(unexpected); }
  }

  public static void main(String[] args) throws Exception {
    Agent agent = new Agent();
    ChannelPolicy policy = new ChannelPolicy();
    AgentChannel channel = new AgentChannel(policy, new AgentSocketClient(agent, System::nanoTime));
    policy.loadRoutes(CallerKind.NATIVE, nativeRoutes());
    emit("opened", channel.open(1, ROOT_TOKEN, Path.of("agent.sock")));
    byte[] body = "{\"kind\":\"call\"}".getBytes(StandardCharsets.UTF_8);

    emit("plain-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body)));
    emit("plain-headers", headersOf(agent.last()));

    Map<String, Object> device = new LinkedHashMap<>();
    device.put("X-ElizaOS-Client-Id", "phone-client-1");
    device.put("X-Eliza-Device-Id", "device-1");
    device.put("X-Eliza-Device-Capabilities", "sms,call");
    device.put("x-eliza-device-key", KEY);
    emit("device-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, device)));
    emit("device-headers", headersOf(agent.last()));
    emit("device-method", json(() -> agent.last().getString("method")));

    emit("stream-outcome", streamed(channel, Map.of("x-elizaos-client-id", "phone-client-1")));
    emit("stream-headers", headersOf(agent.last()));
    emit("stream-method", json(() -> agent.last().getString("method")));

    int before = agent.frames.size();
    emit("credential-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, Map.of("x-eliza-device-token", "secret"))));
    emit("authorization-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, Map.of("Authorization", "Bearer other"))));
    emit("short-key-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, Map.of("x-eliza-device-key", "abc"))));
    emit("unprintable-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, Map.of("x-eliza-device-id", "line\nbreak"))));
    Map<String, Object> many = new LinkedHashMap<>();
    for (int i = 0; i < ChannelPolicy.HEADER_COUNT_LIMIT + 1; i++) many.put("x-eliza-device-fact" + (char) ('a' + i), "v");
    emit("too-many-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, many)));
    emit("refused-stream-outcome", streamed(channel, Map.of("cookie", "a=b")));
    emit("refused-frames-sent", agent.frames.size() - before);

    emit("null-headers-status", answered(channel.request(CallerKind.NATIVE, "POST", PROPOSALS, body, null)));
    emit("null-headers", headersOf(agent.last()));
    wallet(channel, policy, agent);
    scheduledMessagesReview(channel, policy, agent, body);
    System.exit(0);
  }
}
