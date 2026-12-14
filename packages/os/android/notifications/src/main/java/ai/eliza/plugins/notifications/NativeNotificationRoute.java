package ai.eliza.plugins.notifications;

import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** Presentation-only notification routes. No producer URL, auth/runtime switch,
 * nested command or mutable component crosses this closed navigation policy. */
public final class NativeNotificationRoute {
    private static final Set<String> FIXED_VIEWS = Set.of("/chat", "/automations", "/clock", "/notes", "/calendar", "/reminders", "/tasks", "/apps/tasks");
    private static final String UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    private static final Pattern SIGNAL_PROPOSAL = Pattern.compile("/signal/proposals/([1-9][0-9]{0,15})");
    private static final List<Pattern> MESSAGE_LINKS = List.of(
            Pattern.compile("/slack/conversations/[TE][A-Z0-9]{1,31}/[CDG][A-Z0-9]{1,31}(/[0-9]{10}\\.[0-9]{6})?"),
            Pattern.compile("/slack/drafts/slack-draft-" + UUID),
            Pattern.compile("/telegram/chats/(user|chat|channel):[1-9][0-9]{0,15}"),
            Pattern.compile("/signal/chats/((?:aci|group)%3A[A-Za-z0-9_-]{1,64}|note%3Aself|%2B[1-9][0-9]{6,14})"),
            Pattern.compile("/telegram/proposals/[1-9][0-9]{0,15}"));

    public static String view(String deepLink) {
        if (deepLink == null) return null;
        if ("/tasks".equals(deepLink)) return "apps/tasks";
        if (FIXED_VIEWS.contains(deepLink)) return deepLink.substring(1);
        for (Pattern link : MESSAGE_LINKS) if (link.matcher(deepLink).matches()) return deepLink.substring(1);
        java.util.regex.Matcher proposal = SIGNAL_PROPOSAL.matcher(deepLink);
        return proposal.matches() && Long.parseLong(proposal.group(1)) <= 9_007_199_254_740_991L ? deepLink.substring(1) : null;
    }

    static String view(String deepLink, String category, String group, String source) {
        String view = view(deepLink);
        if (view == null) return null;
        boolean signal = view.startsWith("signal/");
        if (source != null && "signal".equals(source) != signal) return null;
        if (!signal) return group != null && group.startsWith("signal:") ? null : view;
        if (!"message".equals(category)) return null;
        String target = view.startsWith("signal/chats/")
                ? view.substring("signal/chats/".length()).replace("%3A", ":").replace("%2B", "+") : "proposal";
        return ("signal:" + target).equals(group) ? view : null;
    }

    static String uri(String scheme, String deepLink, String notificationId, String conversationId, String messageId) {
        String view = view(deepLink);
        if (view == null || scheme == null || !scheme.matches("[A-Za-z][A-Za-z0-9+.-]*")
                || "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)
                || "javascript".equalsIgnoreCase(scheme) || "file".equalsIgnoreCase(scheme)
                || "data".equalsIgnoreCase(scheme) || "content".equalsIgnoreCase(scheme)) return null;
        String route = scheme + "://" + view;
        if (!"chat".equals(view)) return route;
        if (!uuid(notificationId)) return null;
        route += "?notificationId=" + notificationId;
        if (uuid(conversationId)) route += "&conversationId=" + conversationId;
        if (uuid(messageId)) route += "&messageId=" + messageId;
        return route;
    }
    private static boolean uuid(String value) {
        return value != null && value.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    }
}
