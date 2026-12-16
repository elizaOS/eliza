// spec/os/signIn/cloudRequests.md, "The agent reaches the broker only by a bodiless GET on the loopback host, without an origin, with the current launch's bearer"; spec/os/signIn/cloudRequests.md, "The broker forwards only the owner's Gmail, Calendar and Drive reads, with the lease, while the launch's owner holds it"; spec/os/signIn/cloudRequests.md, "The agent gets the cloud's status and body, or a refusal naming why nothing was read, and never the credential that read it"
package ai.eliza.plugins.signin;

import ai.eliza.os.agent.RouteGate.Method;
import ai.eliza.plugins.signin.CloudRequestPolicy.CallPlan;
import ai.eliza.plugins.signin.CloudRequestPolicy.DeviceRoute;
import ai.eliza.plugins.signin.CloudRequestPolicy.Holding;
import ai.eliza.plugins.signin.CloudRequestPolicy.Refusal;
import ai.eliza.plugins.signin.CloudRequestPolicy.Refuse;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

public final class GoogleBrokerPolicy {
  static final String EVENT_ID_PATTERN = "[A-Za-z0-9_-]{1,1024}";
  private static final Pattern EVENT_ID = Pattern.compile(EVENT_ID_PATTERN);
  private static final Pattern DRIVE_ID = Pattern.compile("[A-Za-z0-9_-]{1,256}");

  private GoogleBrokerPolicy() {}

  public record Ask(boolean get, boolean bodiless, boolean loopbackHost, boolean origin, boolean bearer) {}

  public enum AskVerdict { ASK_ADMITTED, NOT_PRIVATE, NOT_AUTHORIZED }

  public enum Read {
    ACCOUNT_LIST, MAIL_SEARCH, CALENDAR_LIST, CALENDAR_FEED, CALENDAR_EVENT_READ,
    DRIVE_ABOUT, DRIVE_DRIVES, DRIVE_FILES, DRIVE_FILE_READ, DRIVE_FILE_CONTENT, DRIVE_FILE_EXPORT,
    DRIVE_FILE_PERMISSIONS, DRIVE_FILE_ACCESS_PROPOSALS, DRIVE_FILE_COMMENTS,
    DRIVE_DOC_READ, DRIVE_SHEET_READ, DRIVE_SHEET_VALUES, DRIVE_SLIDE_READ,
    NOT_BROKERED
  }

  public record Call(Read read, List<String> fields, boolean ownerHolds) {
    public Call { fields = List.copyOf(fields); }
  }

  public sealed interface Outcome permits CloudAnswered, CallRefused, CloudUnreachable, ReplyOversize {}
  public record CloudAnswered(int status) implements Outcome {}
  public record CallRefused(Refusal why) implements Outcome {}
  public record CloudUnreachable() implements Outcome {}
  public record ReplyOversize() implements Outcome {}

  public enum BrokerRefusal {
    BROKER_NOT_FORWARDED("not-brokered"), BROKER_SIGN_IN_REQUIRED("sign-in-required"), BROKER_LEASE_UPGRADE_REQUIRED("mail-lease-upgrade-required"),
    BROKER_UNREACHABLE("cloud-unreachable"), BROKER_REPLY_TOO_LARGE("reply-too-large");

    public final String wire;

    BrokerRefusal(String wire) { this.wire = wire; }
  }

  public sealed interface Reply permits Answer, Refused {}
  public record Answer(int status) implements Reply {}
  public record Refused(int status, BrokerRefusal reason) implements Reply {}

  private static final String GOOGLE = "/api/v1/eliza/google/";
  private static final String CALENDAR_EVENTS_PREFIX = GOOGLE + "calendar/events/";
  private static final String DRIVE_PREFIX = GOOGLE + "drive/";
  private static final String DRIVE_FILES_PREFIX = DRIVE_PREFIX + "files/";
  private static final String DRIVE_DOCS_PREFIX = DRIVE_PREFIX + "docs/";
  private static final String DRIVE_SHEETS_PREFIX = DRIVE_PREFIX + "sheets/";
  private static final String DRIVE_SLIDES_PREFIX = DRIVE_PREFIX + "slides/";
  private static final List<String> DRIVE_SCOPE_FIELDS = List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt");
  private static final List<String> DRIVE_PAGE_FIELDS = List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "pageSize", "pageToken");
  private static final Map<Read, List<String>> PARTS = Map.ofEntries(
    Map.entry(Read.ACCOUNT_LIST, List.of("api", "v1", "eliza", "google", "accounts")),
    Map.entry(Read.MAIL_SEARCH, List.of("api", "v1", "eliza", "google", "gmail", "search")),
    Map.entry(Read.CALENDAR_LIST, List.of("api", "v1", "eliza", "google", "calendar", "calendars")),
    Map.entry(Read.CALENDAR_FEED, List.of("api", "v1", "eliza", "google", "calendar", "feed")),
    Map.entry(Read.CALENDAR_EVENT_READ, List.of("api", "v1", "eliza", "google", "calendar", "events", ":eventId")),
    Map.entry(Read.DRIVE_ABOUT, List.of("api", "v1", "eliza", "google", "drive", "about")),
    Map.entry(Read.DRIVE_DRIVES, List.of("api", "v1", "eliza", "google", "drive", "drives")),
    Map.entry(Read.DRIVE_FILES, List.of("api", "v1", "eliza", "google", "drive", "files")),
    Map.entry(Read.DRIVE_FILE_READ, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId")),
    Map.entry(Read.DRIVE_FILE_CONTENT, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId", "content")),
    Map.entry(Read.DRIVE_FILE_EXPORT, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId", "export")),
    Map.entry(Read.DRIVE_FILE_PERMISSIONS, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId", "permissions")),
    Map.entry(Read.DRIVE_FILE_ACCESS_PROPOSALS, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId", "access-proposals")),
    Map.entry(Read.DRIVE_FILE_COMMENTS, List.of("api", "v1", "eliza", "google", "drive", "files", ":fileId", "comments")),
    Map.entry(Read.DRIVE_DOC_READ, List.of("api", "v1", "eliza", "google", "drive", "docs", ":fileId")),
    Map.entry(Read.DRIVE_SHEET_READ, List.of("api", "v1", "eliza", "google", "drive", "sheets", ":fileId")),
    Map.entry(Read.DRIVE_SHEET_VALUES, List.of("api", "v1", "eliza", "google", "drive", "sheets", ":fileId", "values")),
    Map.entry(Read.DRIVE_SLIDE_READ, List.of("api", "v1", "eliza", "google", "drive", "slides", ":fileId")),
    Map.entry(Read.NOT_BROKERED, List.of()));
  private static final Map<Read, List<String>> FIELDS = Map.ofEntries(
    Map.entry(Read.ACCOUNT_LIST, List.of("side")),
    Map.entry(Read.MAIL_SEARCH, List.of("side", "grantId", "query", "maxResults", "pageToken")),
    Map.entry(Read.CALENDAR_LIST, List.of("side", "grantId", "expectedAccountId")),
    Map.entry(Read.CALENDAR_FEED, List.of("side", "grantId", "calendarId", "expectedAccountId", "timeMin", "timeMax", "timeZone")),
    Map.entry(Read.CALENDAR_EVENT_READ, List.of("side", "grantId", "calendarId", "expectedAccountId")),
    Map.entry(Read.DRIVE_ABOUT, DRIVE_SCOPE_FIELDS),
    Map.entry(Read.DRIVE_DRIVES, DRIVE_PAGE_FIELDS),
    Map.entry(Read.DRIVE_FILES, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "pageSize", "pageToken", "orderBy", "corpora", "driveId", "parentId",
      "nameContains", "fullTextContains", "mimeType", "excludeFolders", "trashed", "starred", "sharedWithMe",
      "modifiedAfter", "modifiedBefore", "ownerEmail", "writerEmail", "readerEmail")),
    Map.entry(Read.DRIVE_FILE_READ, DRIVE_SCOPE_FIELDS),
    Map.entry(Read.DRIVE_FILE_CONTENT, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "rangeStart", "rangeEnd", "previewKind")),
    Map.entry(Read.DRIVE_FILE_EXPORT, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "mimeType", "sourceMimeType")),
    Map.entry(Read.DRIVE_FILE_PERMISSIONS, DRIVE_PAGE_FIELDS),
    Map.entry(Read.DRIVE_FILE_ACCESS_PROPOSALS, DRIVE_PAGE_FIELDS),
    Map.entry(Read.DRIVE_FILE_COMMENTS, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "pageSize", "pageToken", "includeDeleted")),
    Map.entry(Read.DRIVE_DOC_READ, DRIVE_SCOPE_FIELDS),
    Map.entry(Read.DRIVE_SHEET_READ, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "ranges", "includeGridData")),
    Map.entry(Read.DRIVE_SHEET_VALUES, List.of("side", "grantId", "expectedAccountId", "expectedLinkedAt", "range", "valueRenderOption", "majorDimension")),
    Map.entry(Read.DRIVE_SLIDE_READ, DRIVE_SCOPE_FIELDS),
    Map.entry(Read.NOT_BROKERED, List.of()));
  private static final List<Read> STATIC_READS = List.of(
    Read.ACCOUNT_LIST, Read.MAIL_SEARCH, Read.CALENDAR_LIST, Read.CALENDAR_FEED,
    Read.DRIVE_ABOUT, Read.DRIVE_DRIVES, Read.DRIVE_FILES);
  private static final Map<String, Read> TEMPLATE_ROUTES = Map.ofEntries(
    Map.entry(CALENDAR_EVENTS_PREFIX + ":eventId", Read.CALENDAR_EVENT_READ),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId", Read.DRIVE_FILE_READ),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId/content", Read.DRIVE_FILE_CONTENT),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId/export", Read.DRIVE_FILE_EXPORT),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId/permissions", Read.DRIVE_FILE_PERMISSIONS),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId/access-proposals", Read.DRIVE_FILE_ACCESS_PROPOSALS),
    Map.entry(DRIVE_FILES_PREFIX + ":fileId/comments", Read.DRIVE_FILE_COMMENTS),
    Map.entry(DRIVE_DOCS_PREFIX + ":fileId", Read.DRIVE_DOC_READ),
    Map.entry(DRIVE_SHEETS_PREFIX + ":fileId", Read.DRIVE_SHEET_READ),
    Map.entry(DRIVE_SHEETS_PREFIX + ":fileId/values", Read.DRIVE_SHEET_VALUES),
    Map.entry(DRIVE_SLIDES_PREFIX + ":fileId", Read.DRIVE_SLIDE_READ));

  public static AskVerdict askVerdict(Ask ask) {
    if (!ask.get() || !ask.bodiless() || !ask.loopbackHost() || ask.origin()) return AskVerdict.NOT_PRIVATE;
    if (!ask.bearer()) return AskVerdict.NOT_AUTHORIZED;
    return AskVerdict.ASK_ADMITTED;
  }

  public static Read readOf(String path) {
    if (path == null) return Read.NOT_BROKERED;
    for (Read read : STATIC_READS)
      if (path.equals("/" + String.join("/", PARTS.get(read)))) return read;
    if (path.startsWith(CALENDAR_EVENTS_PREFIX)) {
      String eventId = path.substring(CALENDAR_EVENTS_PREFIX.length());
      if (EVENT_ID.matcher(eventId).matches()) return Read.CALENDAR_EVENT_READ;
      return Read.NOT_BROKERED;
    }
    if (path.startsWith(DRIVE_FILES_PREFIX)) {
      String[] rest = path.substring(DRIVE_FILES_PREFIX.length()).split("/", -1);
      if (rest.length == 1 && DRIVE_ID.matcher(rest[0]).matches()) return Read.DRIVE_FILE_READ;
      if (rest.length == 2 && DRIVE_ID.matcher(rest[0]).matches()) {
        return switch (rest[1]) {
          case "content" -> Read.DRIVE_FILE_CONTENT;
          case "export" -> Read.DRIVE_FILE_EXPORT;
          case "permissions" -> Read.DRIVE_FILE_PERMISSIONS;
          case "access-proposals" -> Read.DRIVE_FILE_ACCESS_PROPOSALS;
          case "comments" -> Read.DRIVE_FILE_COMMENTS;
          default -> Read.NOT_BROKERED;
        };
      }
      return Read.NOT_BROKERED;
    }
    if (path.startsWith(DRIVE_DOCS_PREFIX)) {
      String fileId = path.substring(DRIVE_DOCS_PREFIX.length());
      return DRIVE_ID.matcher(fileId).matches() ? Read.DRIVE_DOC_READ : Read.NOT_BROKERED;
    }
    if (path.startsWith(DRIVE_SHEETS_PREFIX)) {
      String[] rest = path.substring(DRIVE_SHEETS_PREFIX.length()).split("/", -1);
      if (rest.length == 1 && DRIVE_ID.matcher(rest[0]).matches()) return Read.DRIVE_SHEET_READ;
      if (rest.length == 2 && DRIVE_ID.matcher(rest[0]).matches() && "values".equals(rest[1])) return Read.DRIVE_SHEET_VALUES;
      return Read.NOT_BROKERED;
    }
    if (path.startsWith(DRIVE_SLIDES_PREFIX)) {
      String fileId = path.substring(DRIVE_SLIDES_PREFIX.length());
      return DRIVE_ID.matcher(fileId).matches() ? Read.DRIVE_SLIDE_READ : Read.NOT_BROKERED;
    }
    return Read.NOT_BROKERED;
  }

  static List<String> queriesFor(String route) {
    if (route == null || !route.startsWith(GOOGLE)) return null;
    Read templated = TEMPLATE_ROUTES.get(route);
    if (templated != null) return FIELDS.get(templated);
    Read read = readOf(route);
    return read == Read.NOT_BROKERED ? null : FIELDS.get(read);
  }

  public static boolean brokered(Call call) {
    return call.read() != Read.NOT_BROKERED && FIELDS.get(call.read()).containsAll(call.fields());
  }

  public static Refusal refusalOf(Call call) {
    if (!brokered(call)) return Refusal.NOT_LISTED;
    if (!call.ownerHolds()) return Refusal.SIGN_IN_REQUIRED;
    return null;
  }

  public static CallPlan brokerPlan(Holding h, Call call) {
    Refusal refused = refusalOf(call);
    if (refused != null) return new Refuse(refused);
    for (DeviceRoute d : CloudRequestPolicy.DEVICE_ROUTES)
      if (d.method() == Method.GET && d.path().equals(PARTS.get(call.read()))) return CloudRequestPolicy.attachFor(h, d);
    return new Refuse(Refusal.NOT_LISTED);
  }

  public static Reply replyOf(Outcome outcome) {
    return switch (outcome) {
      case CloudAnswered answered -> new Answer(answered.status());
      case CallRefused refused -> switch (refused.why()) {
        case NOT_LISTED -> new Refused(404, BrokerRefusal.BROKER_NOT_FORWARDED);
        case SIGN_IN_REQUIRED -> new Refused(403, BrokerRefusal.BROKER_SIGN_IN_REQUIRED);
        case MAIL_LEASE_UPGRADE_REQUIRED -> new Refused(403, BrokerRefusal.BROKER_LEASE_UPGRADE_REQUIRED);
        case NO_ORIGIN, BODY_TOO_LARGE, HEADER_REFUSED, REAUTH_REQUIRED -> new Refused(503, BrokerRefusal.BROKER_UNREACHABLE);
      };
      case CloudUnreachable unreachable -> new Refused(503, BrokerRefusal.BROKER_UNREACHABLE);
      case ReplyOversize oversize -> new Refused(502, BrokerRefusal.BROKER_REPLY_TOO_LARGE);
    };
  }

  public static Outcome outcomeOf(CloudRequests.Outcome sent) {
    return switch (sent) {
      case CloudRequests.Answered answered when answered.body() != null && answered.grant() == null -> new CloudAnswered(answered.status());
      case CloudRequests.Answered answered -> new ReplyOversize();
      case CloudRequests.Failed failed -> switch (failed.failure()) {
        case NOT_LISTED -> new CallRefused(Refusal.NOT_LISTED);
        case SIGN_IN_REQUIRED -> new CallRefused(Refusal.SIGN_IN_REQUIRED);
        case MAIL_LEASE_UPGRADE_REQUIRED -> new CallRefused(Refusal.MAIL_LEASE_UPGRADE_REQUIRED);
        case NO_ORIGIN -> new CallRefused(Refusal.NO_ORIGIN);
        case BODY_TOO_LARGE -> new CallRefused(Refusal.BODY_TOO_LARGE);
        case HEADER_REFUSED -> new CallRefused(Refusal.HEADER_REFUSED);
        case REAUTH_REQUIRED -> new CallRefused(Refusal.REAUTH_REQUIRED);
        case REPLY_TOO_LARGE -> new ReplyOversize();
        case NETWORK, NAME_IN_USE, CANCELLED -> new CloudUnreachable();
      };
    };
  }
}
