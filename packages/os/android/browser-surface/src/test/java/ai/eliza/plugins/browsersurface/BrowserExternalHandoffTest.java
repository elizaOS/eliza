package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.ResolveInfo;
import android.view.Menu;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.RoboCookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.Navigation;
import androidx.webkit.NavigationListener;
import androidx.webkit.Profile;
import androidx.webkit.WebResourceErrorCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import androidx.webkit.WebViewRenderProcess;
import com.getcapacitor.Bridge;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.time.Duration;
import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.annotation.RealObject;
import org.robolectric.shadows.ShadowWebView;
import org.robolectric.util.ReflectionHelpers;

/** Actual Android intent construction. No handler is launched and no call or message is sent. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 29, manifest = Config.NONE)
public final class BrowserExternalHandoffTest {
  private static final String OWNER = "example.owner";
  private static final Set<String> ROUTES = Set.of("owner");
  private static final BrowserTabHostConfig HOST = config(false);
  private static final BrowserTabHostConfig APP_HOST = config(true);
  private static final String[] APP_LINKS = {"whatsapp://send?text=Review", "zoommtg://zoom.us/join?confno=1",
      "tg://resolve?domain=review", "msteams:/l/meetup-join/review", "spotify:track:review", "slack://open"};
  private static BrowserTabHostConfig config(boolean appLinks) {
    return BrowserTabHostConfig.builder("review", "review_private_", "review").hostScheme("owner").appLinks(appLinks)
        .autofillExtras(new BrowserAutofillExtras("review.field", "review.top")).build();
  }
  @Test public void tappedSystemLinksOnlyOpenTheirFixedReviewAction() {
    String[][] links = {{"tel:+15555550100", Intent.ACTION_DIAL},
        {"sms:+15555550100?body=Review%20me", Intent.ACTION_SENDTO},
        {"smsto:+15555550100", Intent.ACTION_SENDTO},
        {"mailto:review@example.invalid", Intent.ACTION_SENDTO},
        {"geo:0,0?q=Review%20place", Intent.ACTION_VIEW}};
    for (String[] link : links) {
      assertTrue(BrowserExternalLinkPolicy.systemLink(link[0]));
      assertEquals(BrowserExternalLinkPolicy.Handoff.REFUSE,
          BrowserExternalLinkPolicy.decide(link[0], false, null, null, null, OWNER, ROUTES));
      Intent intent = BrowserExternalHandoff.intentFor(link[0], OWNER, HOST);
      assertNotNull(intent);
      assertEquals(link[1], intent.getAction());
      assertEquals(link[0], intent.getDataString());
      assertNull(intent.getComponent()); assertNull(intent.getSelector());
      assertNull(intent.getPackage()); assertNull(intent.getExtras());
      assertNull(intent.getClipData()); assertEquals(0, intent.getFlags());
    }
  }
  @Test public void intentLinksCannotSupplyPrivateRoutesOrEffectAuthority() {
    assertNull(BrowserExternalHandoff.intentFor("intent://call/#Intent;scheme=tel;action=android.intent.action.CALL;end", OWNER, HOST));
    assertNull(BrowserExternalHandoff.intentFor("intent://private/#Intent;scheme=owner;end", OWNER, HOST));
    assertNull(BrowserExternalHandoff.intentFor("intent://private/#Intent;scheme=https;package=example.owner;end", OWNER, HOST));
    Intent intent = BrowserExternalHandoff.intentFor("intent://review/#Intent;scheme=https;component=example.other/.Private;launchFlags=0x3;S.untrusted=discard;end", OWNER, HOST);
    assertNotNull(intent); assertEquals(Intent.ACTION_VIEW, intent.getAction());
    assertTrue(intent.hasCategory(Intent.CATEGORY_BROWSABLE));
    assertNull(intent.getComponent()); assertNull(intent.getSelector());
    assertNull(intent.getExtras()); assertNull(intent.getClipData()); assertEquals(0, intent.getFlags());
    assertFalse(BrowserExternalLinkPolicy.systemLink("intent://review/#Intent;scheme=tel;end"));
    assertFalse(BrowserExternalLinkPolicy.systemLink("market://details?id=example.owner"));
  }
  @Test public void malformedAndControlBearingLinksNeverCreateAnIntent() {
    for (String raw : new String[] {"sms:123\n456", "geo:0,0\u0000", "tel:" + "1".repeat(4096), "content://private/item", "owner://private"})
      assertNull(BrowserExternalHandoff.intentFor(raw, OWNER, HOST));
  }
  private static final class Host extends BrowserTabHostPlugin {
    final AppCompatActivity activity;
    final java.util.List<String> notices = new java.util.ArrayList<>();
    final java.util.List<JSObject> findReplies = new java.util.ArrayList<>();
    final java.util.List<JSObject> observedPages = new java.util.ArrayList<>();
    @Override public android.content.Context getContext() { return activity; }
    @Override public androidx.appcompat.app.AppCompatActivity getActivity() { return activity; }
    final BrowserTabHostConfig config;
    Host() { this(HOST); }
    Host(BrowserTabHostConfig config) { this(config, Robolectric.buildActivity(AppCompatActivity.class).get()); }
    Host(BrowserTabHostConfig config, AppCompatActivity activity) { this.config = config; this.activity = activity; }
    @Override protected BrowserTabHostConfig tabHostConfig() { return config; }
    @Override protected BrowserBookmarkStore openBookmarkStore(android.content.Context context) { throw new AssertionError("Handoff opens no bookmark store"); }
    @Override protected BrowserSessionStore openSessionStore(android.content.Context context) { throw new AssertionError("Handoff opens no session store"); }
    @Override protected void notifyListeners(String event, com.getcapacitor.JSObject value) {
      if ("findResult".equals(event)) findReplies.add(value);
      if ("stateChanged".equals(event)) observedPages.add(value);
      if ("notice".equals(event) && value != null) {
        String message = value.getString("message");
        if (message != null && !message.isEmpty()) notices.add(message);
      }
    }
  }
  private static Object tab(Host host) throws Exception {
    Class<?> type = Class.forName(BrowserTabHostPlugin.class.getName() + "$Tab");
    java.lang.reflect.Constructor<?> constructor = type.getDeclaredConstructor(); constructor.setAccessible(true);
    Object tab = constructor.newInstance();
    org.robolectric.util.ReflectionHelpers.setField(tab, "id", "selected");
    org.robolectric.util.ReflectionHelpers.setField(tab, "web", new android.webkit.WebView(host.activity));
    java.util.Map<String, Object> tabs = org.robolectric.util.ReflectionHelpers.getField(host, "tabs");
    tabs.put("selected", tab); org.robolectric.util.ReflectionHelpers.setField(host, "presentedId", "selected"); return tab;
  }
  public static final class FocusedActivity extends AppCompatActivity {
    @Override public boolean hasWindowFocus() { return true; }
  }

  public static final class NavigationActivity extends AppCompatActivity {
    private FrameLayout content;
    @Override public <T extends View> T findViewById(int id) {
      if (id != android.R.id.content) return super.findViewById(id);
      if (content == null) { content = new FrameLayout(this); content.setId(id); }
      return content.findViewById(id);
    }
  }

  public static final class FailedPageActivity extends AppCompatActivity {
    @Override public boolean hasWindowFocus() { return true; }
    @Override public boolean onCreatePanelMenu(int feature, Menu menu) { return false; }
    @Override public <T extends View> T findViewById(int id) { return getWindow().findViewById(id); }
  }

  @Implements(value = WebViewFeature.class, isInAndroidSdk = false)
  public static final class NavigationFeatures {
    @Implementation protected static boolean isFeatureSupported(String name) {
      return Set.of(WebViewFeature.MULTI_PROFILE, WebViewFeature.MULTI_PROCESS, WebViewFeature.GET_WEB_VIEW_RENDERER,
          WebViewFeature.NAVIGATION_LISTENER, WebViewFeature.VISUAL_STATE_CALLBACK).contains(name);
    }
  }

  @Implements(value = WebViewFeature.class, isInAndroidSdk = false)
  public static final class FailedPageFeatures {
    @Implementation protected static boolean isFeatureSupported(String name) {
      return WebViewFeature.NAVIGATION_GET_WEB_RESOURCE_ERROR.equals(name)
          || WebViewFeature.DELETE_BROWSING_DATA.equals(name) || NavigationFeatures.isFeatureSupported(name);
    }
  }

  @Implements(value = Navigation.class, isInAndroidSdk = false)
  public static final class NavigationErrors {
    private static final Map<Navigation, WebResourceErrorCompat> errors = new IdentityHashMap<>();
    @RealObject private Navigation navigation;
    @Implementation protected WebResourceErrorCompat getWebResourceError() { return errors.get(navigation); }
  }

  @Implements(value = WebViewCompat.class, isInAndroidSdk = false)
  public static final class NavigationCompat {
    private static NavigationListener events;
    private static Runnable paint;
    @Implementation protected static void setProfile(WebView web, String name) {}
    @Implementation protected static boolean isMultiProcessEnabled() { return true; }
    @Implementation protected static Profile getProfile(WebView web) {
      CookieManager cookies = new RoboCookieManager() {
        private boolean accepts;
        @Override public void setAcceptThirdPartyCookies(WebView view, boolean value) { accepts = value; }
        @Override public boolean acceptThirdPartyCookies(WebView view) { return accepts; }
      };
      return (Profile) Proxy.newProxyInstance(Profile.class.getClassLoader(), new Class<?>[]{Profile.class},
          (proxy, method, arguments) -> "getCookieManager".equals(method.getName()) ? cookies : null);
    }
    @Implementation protected static WebViewRenderProcess getWebViewRenderProcess(WebView web) {
      return new WebViewRenderProcess() { @Override public boolean terminate() { return true; } };
    }
    @Implementation protected static void addNavigationListener(WebView web, NavigationListener listener) { events = listener; }
    @Implementation protected static void postVisualStateCallback(WebView web, long id, WebViewCompat.VisualStateCallback callback) {
      paint = () -> callback.onComplete(id);
    }
  }

  private static final class EnginePeer implements InvocationHandler {
    private final Map<String, Object> evidence;
    private Object peer;
    EnginePeer(Map<String, Object> evidence) { this.evidence = evidence; }
    @Override public Object invoke(Object proxy, Method method, Object[] arguments) throws Exception {
      if (!method.getName().equals("getOrCreatePeer")) return evidence.get(method.getName());
      if (peer == null) peer = ((Callable<?>) arguments[0]).call();
      return peer;
    }
  }

  private static Navigation observedNavigation(String url, boolean sameDocument, EnginePeer page) {
    return observedNavigation(url, sameDocument, page, false, false);
  }

  private static Navigation observedNavigation(String url, boolean sameDocument, EnginePeer page, boolean back, boolean forward) {
    return Navigation.forInvocationHandler(new EnginePeer(Map.of("getUrl", url, "getPage", page,
        "didCommit", true, "didCommitErrorPage", false, "isSameDocument", sameDocument,
        "wasInitiatedByPage", !back && !forward, "isBack", back, "isForward", forward)));
  }

  private static String moveWithinPage(Host host, WebView web, EnginePeer page, String command, String url) throws Exception {
    NavigationCompat.paint = null;
    LoadingCall move = new LoadingCall("command", new JSObject().put("command", command));
    host.command(move);
    assertNotNull(move.reply);
    boolean back = "back".equals(command);
    Navigation completed = observedNavigation(url, true, page, back, !back);
    NavigationCompat.events.onNavigationStarted(completed);
    assertEquals(url, web.getUrl());
    NavigationCompat.events.onNavigationCompleted(completed);
    assertTrue(host.observedPages.getLast().getBoolean("loading"));
    assertNotNull("A same-page history command still needs visual evidence", NavigationCompat.paint);
    NavigationCompat.paint.run();
    JSObject result = host.observedPages.getLast();
    String historyLoad = move.reply.getString("navigation");
    assertEquals(url, result.getString("url"));
    assertEquals(historyLoad, result.getString("navigation"));
    assertTrue(result.getBoolean("committed"));
    assertFalse(result.getBoolean("loading"));
    assertFalse(result.optBoolean("sameDocument"));
    return historyLoad;
  }

  // spec/browser/screen/address.md, "A page that replaces its own address at its own origin, without loading another document, is still the same load"; spec/browser/screen/address.md, "Back and forward move through the tab's own pages"
  @Test @Config(shadows = {NavigationFeatures.class, NavigationCompat.class})
  public void aPageCanChangeItsAddressBeforePaintAndAfterShowing() throws Exception {
    String original = "https://example.invalid/original";
    String rewritten = "https://example.invalid/rewritten";
    String fragment = rewritten + "#details";
    Host host = new Host(HOST, Robolectric.buildActivity(NavigationActivity.class).get());
    ReflectionHelpers.setField(host, "downloads", new BrowserDownloads(host.activity, new BrowserDownloads.Config("fixture", false)));
    LoadingCall create = new LoadingCall("create", new JSObject());
    host.create(create);
    assertNotNull(create.reply);
    Map<String, Object> tabs = ReflectionHelpers.getField(host, "tabs");
    WebView web = ReflectionHelpers.getField(tabs.get("selected"), "web");
    try {
      Shadows.shadowOf(web).performNoPageLoadClientCallbacks();
      WebViewClient client = Shadows.shadowOf(web).getWebViewClient();
      LoadingCall navigate = new LoadingCall("navigate", new JSObject().put("url", original));
      host.navigate(navigate);
      assertNotNull(navigate.reply);
      EnginePeer page = new EnginePeer(Map.of("getUrl", original));
      Navigation began = observedNavigation(original, false, page);
      if (NavigationCompat.events != null) NavigationCompat.events.onNavigationStarted(began);
      client.onPageStarted(web, original, null);
      if (NavigationCompat.events != null) NavigationCompat.events.onNavigationCompleted(began);
      String nativeLoad = host.observedPages.getLast().getString("navigation");

      ReflectionHelpers.setField(Shadows.shadowOf(web), "originalUrl", rewritten);
      if (NavigationCompat.events != null) NavigationCompat.events.onNavigationCompleted(observedNavigation(rewritten, true, page));
      client.onPageCommitVisible(web, original);
      client.onPageFinished(web, rewritten);
      assertTrue(host.observedPages.getLast().getBoolean("loading"));
      if (NavigationCompat.paint != null) NavigationCompat.paint.run();
      NavigationCompat.paint = null;
      assertEquals(rewritten, host.observedPages.getLast().getString("url"));
      assertTrue(host.observedPages.getLast().getBoolean("committed"));
      assertFalse(host.observedPages.getLast().getBoolean("loading"));

      ReflectionHelpers.setField(Shadows.shadowOf(web), "originalUrl", fragment);
      if (NavigationCompat.events != null) NavigationCompat.events.onNavigationCompleted(observedNavigation(fragment, true, page));
      JSObject current = host.observedPages.getLast();
      assertEquals(fragment, current.getString("url"));
      assertEquals(nativeLoad, current.getString("navigation"));
      assertTrue(current.getBoolean("sameDocument"));

      Shadows.shadowOf(web).pushEntryToHistory(rewritten);
      Shadows.shadowOf(web).pushEntryToHistory(fragment);
      String backLoad = moveWithinPage(host, web, page, "back", rewritten);
      String forwardLoad = moveWithinPage(host, web, page, "forward", fragment);
      assertNotEquals(nativeLoad, backLoad);
      assertNotEquals(backLoad, forwardLoad);
      assertEquals(1, Shadows.shadowOf(web).getGoBackInvocations());
      assertEquals(1, Shadows.shadowOf(web).getGoForwardInvocations());

      NavigationCompat.paint = null;
      host.command(new LoadingCall("command", new JSObject().put("command", "back")));
      Navigation stale = observedNavigation(rewritten, true, page, true, false);
      NavigationCompat.events.onNavigationStarted(stale);
      host.navigate(new LoadingCall("navigate", new JSObject().put("url", rewritten)));
      NavigationCompat.events.onNavigationCompleted(stale);
      assertNull(NavigationCompat.paint);
      assertTrue(host.observedPages.getLast().getBoolean("loading"));
    } finally { web.destroy(); }
  }

  private static final class LoadingCall extends PluginCall {
    JSObject reply;
    boolean refused;
    LoadingCall(String method, JSObject arguments) {
      this(method, arguments, "selected");
    }
    LoadingCall(String method, JSObject arguments, String tab) {
      super(null, "browser", "test", method, arguments.put("session", "loading-session").put("id", tab));
    }
    @Override public void resolve(JSObject data) { reply = data; }
    @Override public void resolve() { reply = new JSObject(); }
    @Override public void reject(String message) { refused = true; }
  }

  private static Navigation failedNavigation(String url, int code) {
    WebResourceErrorCompat error = new WebResourceErrorCompat() {
      @Override public int getErrorCode() { return code; }
      @Override public int getDebugCode() { return 0; }
      @Override public CharSequence getDescription() { return "fixture"; }
    };
    Navigation navigation = Navigation.forInvocationHandler(new EnginePeer(Map.of("getUrl", url, "isSameDocument", false,
        "didCommit", true, "didCommitErrorPage", true)));
    NavigationErrors.errors.put(navigation, error);
    return navigation;
  }

  private static ResolveInfo genericBrowser() {
    ResolveInfo browser = new ResolveInfo();
    browser.activityInfo = new ActivityInfo();
    browser.activityInfo.packageName = "example.browser";
    browser.activityInfo.name = "example.browser.Main";
    browser.activityInfo.enabled = true;
    browser.activityInfo.exported = true;
    browser.activityInfo.applicationInfo = new ApplicationInfo();
    browser.activityInfo.applicationInfo.enabled = true;
    browser.filter = new IntentFilter(Intent.ACTION_VIEW);
    browser.filter.addCategory(Intent.CATEGORY_DEFAULT);
    browser.filter.addCategory(Intent.CATEGORY_BROWSABLE);
    browser.filter.addDataScheme("https");
    return browser;
  }

  private static void layoutStatus(FrameLayout content) {
    int size = View.MeasureSpec.makeMeasureSpec(350, View.MeasureSpec.EXACTLY);
    content.measure(size, size);
    content.layout(0, 0, 350, 350);
  }

  // spec/browser/screen/share.md, "Only an unreachable HTTPS address makes a failed page leave, and only from a normal tab"; spec/browser/screen/share.md, "The next load of the page ends the offer for a failed page"
  @Test @Config(shadows = {FailedPageFeatures.class, NavigationCompat.class, NavigationErrors.class})
  public void onlyTheCurrentFailedNavigationCanOpenTheBrowserChooser() throws Exception {
    try (var controller = Robolectric.buildActivity(FailedPageActivity.class)) {
      FailedPageActivity activity = controller.get();
      WebView owner = new WebView(activity);
      owner.setId(com.getcapacitor.android.R.id.webview);
      activity.getWindow().setContentView(owner);
      controller.visible().windowFocusChanged(true);
      PackageInfo provider = new PackageInfo();
      provider.packageName = "com.android.webview";
      provider.versionName = "150.0.0.0";
      ShadowWebView.setCurrentWebViewPackage(provider);
      CapConfig config = new CapConfig.Builder(activity).setResolveServiceWorkerRequests(false).create();
      Bridge bridge = new Bridge.Builder(activity).setConfig(config).create();
      Host host = new Host(HOST, activity);
      host.setBridge(bridge);
      ReflectionHelpers.setField(host, "namespace", HOST.newPrivateNamespace("fixture123456789"));
      ReflectionHelpers.setField(host, "downloads", new BrowserDownloads(activity, new BrowserDownloads.Config("fixture", false)));
      ReflectionHelpers.setField(host, "externalBrowserResolver", (java.util.function.Function<Intent, List<ResolveInfo>>)
          intent -> List.of(genericBrowser()));
      LoadingCall create = new LoadingCall("create", new JSObject());
      host.create(create);
      assertNotNull(create.reply);
      Map<String, Object> tabs = ReflectionHelpers.getField(host, "tabs");
      WebView web = ReflectionHelpers.getField(tabs.get("selected"), "web");
      try {
        host.present(new LoadingCall("present", new JSObject().put("width", 200).put("height", 200)));
        Shadows.shadowOf(web).performNoPageLoadClientCallbacks();
        WebViewClient client = Shadows.shadowOf(web).getWebViewClient();
        String url = "https://unreachable.example.invalid/path";
        Navigation old = failedNavigation(url, WebViewClient.ERROR_CONNECT);
        host.navigate(new LoadingCall("navigate", new JSObject().put("url", url)));
        NavigationCompat.events.onNavigationStarted(old);
        client.onPageStarted(web, url, null);
        String oldNavigation = host.observedPages.getLast().getString("navigation");

        host.navigate(new LoadingCall("navigate", new JSObject().put("url", url)));
        Navigation current = failedNavigation(url, WebViewClient.ERROR_TIMEOUT);
        NavigationCompat.events.onNavigationStarted(current);
        client.onPageStarted(web, url, null);
        NavigationCompat.events.onNavigationCompleted(old);
        assertTrue(host.observedPages.getLast().getBoolean("loading"));
        assertFalse(host.observedPages.getLast().has("elsewhereUrl"));
        NavigationCompat.events.onNavigationCompleted(current);
        JSObject failure = host.observedPages.getLast();
        assertEquals(url, failure.getString("elsewhereUrl"));
        assertFalse(failure.getBoolean("committed"));

        String navigation = failure.getString("navigation");
        LoadingCall stale = new LoadingCall("openFailedPage", new JSObject().put("navigation", oldNavigation).put("url", url));
        LoadingCall substituted = new LoadingCall("openFailedPage", new JSObject().put("navigation", navigation).put("url", url + "?other"));
        LoadingCall committed = new LoadingCall("openExternalBrowser", new JSObject().put("navigation", navigation).put("url", url));
        host.openFailedPage(stale);
        host.openFailedPage(substituted);
        host.openExternalBrowser(committed);
        assertTrue(stale.refused);
        assertTrue(substituted.refused);
        assertTrue(committed.refused);
        assertNull(Shadows.shadowOf(activity).getNextStartedActivity());

        JSObject presentation = new JSObject().put("layer", "below-host").put("x", 0).put("y", 0)
            .put("width", 300).put("height", 250).put("hostRects", new JSArray());
        host.present(new LoadingCall("present", presentation));
        FrameLayout content = activity.findViewById(android.R.id.content);
        layoutStatus(content);
        var status = host.visibleTabStatus(owner);
        assertNotNull("The native Browser status is visible below the host chrome", status);
        TextView shown = ReflectionHelpers.getField(tabs.get("selected"), "message");
        assertEquals(shown.getText().toString(), status.text());
        assertTrue(status.stillVisible().getAsBoolean());
        host.present(new LoadingCall("present", presentation.put("x", -260)));
        layoutStatus(content);
        assertFalse(status.stillVisible().getAsBoolean());
        assertNull(host.visibleTabStatus(owner));
        JSObject clip = new JSObject().put("x", 0).put("y", 0).put("width", 300).put("height", 250).put("radius", 0);
        host.present(new LoadingCall("present", presentation.put("x", 0).put("hostRects", new JSArray().put(clip))));
        layoutStatus(content);
        assertFalse(status.stillVisible().getAsBoolean());
        assertNull(host.visibleTabStatus(owner));
        host.present(new LoadingCall("present", presentation.put("hostRects", new JSArray())));

        LoadingCall open = new LoadingCall("openFailedPage", new JSObject().put("navigation", navigation).put("url", url));
        host.openFailedPage(open);
        assertNotNull(open.reply);
        Intent chooser = Shadows.shadowOf(activity).getNextStartedActivity();
        assertNotNull(chooser);
        assertEquals(Intent.ACTION_CHOOSER, chooser.getAction());
        assertFalse(chooser.getBooleanExtra(Intent.EXTRA_AUTO_LAUNCH_SINGLE_CHOICE, true));
        Intent external = chooser.getParcelableExtra(Intent.EXTRA_INTENT);
        assertNotNull(external);
        assertEquals(url, external.getDataString());
        assertEquals("example.browser", external.getComponent().getPackageName());
        assertNull(external.getExtras());

        host.navigate(new LoadingCall("navigate", new JSObject().put("url", url)));
        Navigation refused = failedNavigation(url, WebViewClient.ERROR_FAILED_SSL_HANDSHAKE);
        NavigationCompat.events.onNavigationStarted(refused);
        client.onPageStarted(web, url, null);
        client.onReceivedSslError(web, ReflectionHelpers.callConstructor(android.webkit.SslErrorHandler.class), null);
        NavigationCompat.events.onNavigationCompleted(refused);
        assertFalse("A new navigation retires the old status lease", status.stillVisible().getAsBoolean());
        JSObject certificate = host.observedPages.getLast();
        assertFalse(certificate.has("elsewhereUrl"));
        LoadingCall blocked = new LoadingCall("openFailedPage", new JSObject().put("navigation", certificate.getString("navigation")).put("url", url));
        host.openFailedPage(blocked);
        assertTrue(blocked.refused);
        assertNull(Shadows.shadowOf(activity).getNextStartedActivity());

        LoadingCall createPrivate = new LoadingCall("create", new JSObject().put("private", true), "private-tab");
        host.create(createPrivate);
        assertNotNull(createPrivate.reply);
        WebView privateWeb = ReflectionHelpers.getField(tabs.get("private-tab"), "web");
        try {
          host.present(new LoadingCall("present", presentation, "private-tab"));
          Shadows.shadowOf(privateWeb).performNoPageLoadClientCallbacks();
          WebViewClient privateClient = Shadows.shadowOf(privateWeb).getWebViewClient();
          host.navigate(new LoadingCall("navigate", new JSObject().put("url", url), "private-tab"));
          Navigation privateFailure = failedNavigation(url, WebViewClient.ERROR_CONNECT);
          NavigationCompat.events.onNavigationStarted(privateFailure);
          privateClient.onPageStarted(privateWeb, url, null);
          NavigationCompat.events.onNavigationCompleted(privateFailure);
          layoutStatus(content);
          TextView privateMessage = ReflectionHelpers.getField(tabs.get("private-tab"), "message");
          assertTrue("The private tab still renders a native status", privateMessage.isShown());
          assertNull("The visible private status is withheld", host.visibleTabStatus(owner));
          assertFalse(host.observedPages.getLast().has("elsewhereUrl"));
        } finally {
          privateWeb.destroy();
        }
      } finally {
        NavigationErrors.errors.clear();
        web.destroy();
        bridge.onDestroy();
      }
    }
  }

  // spec/browser/screen/address.md, "Stop ends the load under way, and its late answer is refused"
  @Test public void stoppingUsesTheAcceptedLoadAcrossItsWebViewStartAndRefusesAnOlderLoad() throws Exception {
    Host host = new Host(HOST, Robolectric.buildActivity(FocusedActivity.class).get());
    Object tab = tab(host);
    WebView web = ReflectionHelpers.getField(tab, "web");
    try {
      ReflectionHelpers.setField(host, "session", "loading-session");
      ReflectionHelpers.setField(tab, "message", new TextView(host.activity));
      LoadingCall first = new LoadingCall("navigate", new JSObject().put("url", "https://example.invalid/first"));
      host.navigate(first);
      assertNotNull(first.reply);
      String firstNavigation = first.reply.getString("navigation");
      java.lang.reflect.Method engineStarted = BrowserTabHostPlugin.class.getDeclaredMethod("loading", tab.getClass(), boolean.class);
      engineStarted.setAccessible(true);
      engineStarted.invoke(host, tab, true);
      assertNotEquals(firstNavigation, String.valueOf((long) ReflectionHelpers.getField(tab, "navigation")));

      LoadingCall stillFirst = new LoadingCall("command", new JSObject().put("command", "stop").put("navigation", firstNavigation));
      host.command(stillFirst);
      assertNotNull(stillFirst.reply);
      assertEquals(Boolean.FALSE, stillFirst.reply.getBoolean("loading"));

      LoadingCall second = new LoadingCall("navigate", new JSObject().put("url", "https://example.invalid/second"));
      host.navigate(second);
      assertNotNull(second.reply);
      LoadingCall tooLate = new LoadingCall("command", new JSObject().put("command", "stop").put("navigation", firstNavigation));
      host.command(tooLate);
      assertTrue(tooLate.refused);
      assertEquals(Boolean.TRUE, ReflectionHelpers.getField(tab, "loading"));
    } finally { web.destroy(); }
  }
  // spec/browser/screen/address.md, "Only the answer to the latest search counts"
  @Test public void findRepliesKeepTheSearchActiveWhenAndroidIssuedThem() throws Exception {
    Host host = new Host();
    Object tab = tab(host);
    WebView web = ReflectionHelpers.getField(tab, "web");
    try {
      ReflectionHelpers.setField(host, "session", "loading-session");
      ReflectionHelpers.setField(tab, "navigation", 2L);
      ReflectionHelpers.setField(tab, "committed", true);
      java.lang.reflect.Method found = BrowserTabHostPlugin.class.getDeclaredMethod(
          "findResult", tab.getClass(), int.class, int.class, boolean.class);
      found.setAccessible(true);

      LoadingCall first = new LoadingCall("find", new JSObject().put("query", "cats").put("navigation", "2").put("ticket", 41));
      host.find(first);
      assertNotNull(first.reply);
      found.invoke(host, tab, 0, 3, true);
      JSObject queued = host.findReplies.get(0);

      LoadingCall stale = new LoadingCall("find", new JSObject().put("query", "dogs").put("navigation", "1").put("ticket", 42));
      host.find(stale);
      assertTrue(stale.refused);
      LoadingCall current = new LoadingCall("find", new JSObject().put("query", "dogs").put("navigation", "2").put("ticket", 42));
      host.find(current);
      assertNotNull(current.reply);
      found.invoke(host, tab, 0, 2, true);
      assertEquals(41L, queued.getLong("ticket"));
      assertEquals("2", queued.getString("navigation"));
      assertEquals(42L, host.findReplies.get(1).getLong("ticket"));

      host.clearFind(new LoadingCall("clearFind", new JSObject()));
      assertTrue(host.findReplies.get(2).getBoolean("cleared"));
      found.invoke(host, tab, 0, 2, true);
      assertEquals(3, host.findReplies.size());
    } finally { web.destroy(); }
  }

  private static final class FindEngine extends WebView {
    final List<Boolean> steps = new ArrayList<>();
    String address = "https://example.invalid/current";

    FindEngine(AppCompatActivity activity) { super(activity); }
    @Override public boolean isShown() { return true; }
    @Override public String getUrl() { return address; }
    @Override public void findAllAsync(String query) {}
    @Override public void findNext(boolean forward) { steps.add(forward); }
    @Override public void clearMatches() {}
  }

  private record Finding(Host host, Object tab, FindEngine engine, Method callback) implements AutoCloseable {
    static Finding open() throws Exception {
      Host host = new Host();
      Object tab = BrowserExternalHandoffTest.tab(host);
      WebView previous = ReflectionHelpers.getField(tab, "web");
      previous.destroy();
      FindEngine engine = new FindEngine(host.activity);
      ReflectionHelpers.setField(tab, "web", engine);
      ReflectionHelpers.setField(tab, "url", engine.address);
      ReflectionHelpers.setField(tab, "navigation", 2L);
      ReflectionHelpers.setField(tab, "committed", true);
      ReflectionHelpers.setField(host, "session", "loading-session");
      Method callback = BrowserTabHostPlugin.class.getDeclaredMethod("findResult", tab.getClass(), int.class, int.class, boolean.class);
      callback.setAccessible(true);
      return new Finding(host, tab, engine, callback);
    }

    void found(int position, int count, boolean done) throws Exception {
      callback.invoke(host, tab, position - 1, count, done);
    }

    void search(String query, int ticket) {
      LoadingCall find = new LoadingCall("find", new JSObject().put("query", query).put("navigation", "2").put("ticket", ticket));
      host.find(find);
      assertNotNull(find.reply);
    }

    LoadingCall step(int ticket, int index, int count, boolean forward) {
      LoadingCall step = new LoadingCall("stepFind", new JSObject().put("navigation", "2").put("ticket", ticket)
          .put("index", index).put("count", count).put("forward", forward));
      host.stepFind(step);
      return step;
    }

    void ownerStep(boolean forward) {
      LoadingCall step = new LoadingCall("findNext", new JSObject().put("forward", forward));
      host.findNext(step);
      assertNotNull(step.reply);
    }

    @Override public void close() { engine.destroy(); }
  }

  // spec/browser/screen/address.md, "Next and previous move between the matches there are"
  @Test public void verifiesOnlyTheExpectedStepOnTheCurrentCompletedSearch() throws Exception {
    try (Finding finding = Finding.open()) {
      finding.search("cats", 41);
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));
      finding.found(1, 3, true);
      assertFalse(finding.step(40, 1, 3, false).reply.getBoolean("applied"));
      assertFalse(finding.step(41, 2, 3, false).reply.getBoolean("applied"));
      assertFalse(finding.step(41, 1, 2, false).reply.getBoolean("applied"));
      String address = finding.engine.address;
      finding.engine.address = "https://example.invalid/other";
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));
      finding.engine.address = address;
      ReflectionHelpers.setField(finding.host, "presentedId", "other");
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));
      ReflectionHelpers.setField(finding.host, "presentedId", "selected");
      assertEquals(List.of(), finding.engine.steps);

      LoadingCall previous = finding.step(41, 1, 3, false);
      assertEquals(List.of(false), finding.engine.steps);
      assertNull(previous.reply);
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));
      finding.found(3, 3, false);
      assertNull(previous.reply);
      finding.found(3, 3, true);
      assertTrue(previous.reply.getBoolean("applied"));
      LoadingCall next = finding.step(41, 3, 3, true);
      assertNull(next.reply);
      finding.found(1, 3, true);
      assertTrue(next.reply.getBoolean("applied"));

      finding.search("single", 42);
      finding.found(1, 1, true);
      assertFalse(finding.step(42, 1, 1, true).reply.getBoolean("applied"));
      assertEquals(List.of(false, true), finding.engine.steps);
    }
  }

  // spec/browser/screen/address.md, "Next and previous move between the matches there are"
  @Test public void ownerRepeatsKeepWorkingAndAnUncertainStepNeedsAFreshSearch() throws Exception {
    try (Finding finding = Finding.open()) {
      finding.search("cats", 41);
      finding.found(1, 3, true);
      finding.ownerStep(true);
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));
      finding.ownerStep(false);
      assertEquals(List.of(true, false), finding.engine.steps);
      finding.found(2, 3, true);
      finding.found(1, 3, true);
      assertFalse(finding.step(41, 1, 3, false).reply.getBoolean("applied"));

      finding.search("dogs", 42);
      finding.found(1, 3, true);
      LoadingCall overtaken = finding.step(42, 1, 3, false);
      finding.ownerStep(true);
      assertFalse(overtaken.reply.getBoolean("applied"));
      finding.found(3, 3, true);
      assertFalse(finding.step(42, 3, 3, true).reply.getBoolean("applied"));
      assertEquals(List.of(true, false, false, true), finding.engine.steps);

      finding.search("birds", 43);
      finding.found(1, 3, true);
      LoadingCall late = finding.step(43, 1, 3, true);
      assertNull(late.reply);
      Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(Duration.ofSeconds(2));
      assertFalse(late.reply.getBoolean("applied"));
      finding.found(2, 3, true);
      assertFalse(finding.step(43, 2, 3, false).reply.getBoolean("applied"));

      finding.search("fish", 44);
      finding.found(1, 3, true);
      LoadingCall changed = finding.step(44, 1, 3, true);
      finding.found(2, 4, true);
      assertFalse(changed.reply.getBoolean("applied"));
      assertFalse(finding.step(44, 2, 4, true).reply.getBoolean("applied"));

      finding.search("plants", 45);
      finding.found(1, 3, true);
      LoadingCall closed = finding.step(45, 1, 3, true);
      finding.host.clearFind(new LoadingCall("clearFind", new JSObject()));
      assertFalse(closed.reply.getBoolean("applied"));
      finding.found(2, 3, true);
      assertFalse(finding.step(45, 2, 3, false).reply.getBoolean("applied"));
    }
  }

  @Implements(value = WebViewFeature.class, isInAndroidSdk = false)
  public static final class SiteStorage {
    private static int attempts;
    @Implementation public static boolean isFeatureSupported(String feature) {
      if (WebViewFeature.DELETE_BROWSING_DATA.equals(feature)) attempts++;
      return false;
    }
  }
  private static final class SiteClearCall extends PluginCall {
    boolean refused;
    SiteClearCall(String url, String navigation) {
      super(null, "browser", "test", "clearSiteData", new JSObject()
          .put("session", "review-session").put("id", "selected").put("url", url).put("navigation", navigation));
    }
    @Override public void reject(String message) { refused = true; }
  }
  // spec/browser/screen/site.md, "Clearing a site's data needs a loaded site, and runs one at a time"
  @Test @Config(shadows = SiteStorage.class)
  public void clearingSiteDataChecksTheReviewedDocumentBeforeReachingWebStorage() throws Exception {
    Host host = new Host();
    Object tab = tab(host);
    WebView web = ReflectionHelpers.getField(tab, "web");
    try {
      String address = "https://example.invalid/";
      web.loadUrl(address);
      assertEquals(address, web.getUrl());
      ReflectionHelpers.setField(host, "session", "review-session");
      ReflectionHelpers.setField(host, "presentedId", null);
      ReflectionHelpers.setField(tab, "url", address);
      ReflectionHelpers.setField(tab, "navigation", 2L);
      ReflectionHelpers.setField(tab, "committed", true);
      SiteStorage.attempts = 0;

      SiteClearCall old = new SiteClearCall(address, "1");
      host.clearSiteData(old);
      assertTrue(old.refused);
      assertEquals(0, SiteStorage.attempts);

      SiteClearCall missing = new SiteClearCall(address, null);
      host.clearSiteData(missing);
      assertTrue(missing.refused);
      ReflectionHelpers.setField(tab, "loading", true);
      SiteClearCall loading = new SiteClearCall(address, "2");
      host.clearSiteData(loading);
      assertTrue(loading.refused);
      assertEquals(0, SiteStorage.attempts);

      ReflectionHelpers.setField(tab, "loading", false);
      host.clearSiteData(new SiteClearCall(address, "2"));
      assertEquals(1, SiteStorage.attempts);
    } finally { web.destroy(); }
  }
  private static void handoff(Host host, Object tab, String uri, boolean gesture) throws Exception {
    java.lang.reflect.Method method = BrowserTabHostPlugin.class.getDeclaredMethod("handoff", tab.getClass(), String.class, boolean.class);
    method.setAccessible(true); method.invoke(host, tab, uri, gesture);
  }
  @Test public void selectedTappedSystemLinkCanResolveToTheHostWithoutSending() throws Exception {
    Host host = new Host(); Object tab = tab(host);
    try {
      for (String raw : new String[] {"tel:+15555550100", "smsto:+15555550100", "geo:0,0?q=Review"}) {
        Intent expected = BrowserExternalHandoff.intentFor(raw, host.activity.getPackageName(), HOST);
        android.content.pm.ResolveInfo own = new android.content.pm.ResolveInfo(); own.activityInfo = new android.content.pm.ActivityInfo(); own.activityInfo.packageName = host.activity.getPackageName(); own.activityInfo.name = "ReviewTarget";
        org.robolectric.Shadows.shadowOf(host.activity.getPackageManager()).addResolveInfoForIntent(expected, own);
        handoff(host, tab, raw, true);
        Intent opened = org.robolectric.Shadows.shadowOf(host.activity).getNextStartedActivity();
        assertNotNull(opened); assertEquals(expected.getAction(), opened.getAction()); assertEquals(raw, opened.getDataString());
        assertNull(org.robolectric.Shadows.shadowOf(host.activity).getNextStartedActivity());
      }
    } finally { ((android.webkit.WebView) org.robolectric.util.ReflectionHelpers.getField(tab, "web")).destroy(); }
  }
  @Test public void retiredBackgroundUnselectedAndUntappedTabsCannotHandoff() throws Exception {
    for (String refusal : new String[] {"paused", "destroyed", "dead", "unselected", "replaced", "no-tap"}) {
      Host host = new Host(); Object tab = tab(host);
      try {
        if (refusal.equals("paused") || refusal.equals("destroyed")) org.robolectric.util.ReflectionHelpers.setField(host, refusal, true);
        if (refusal.equals("dead")) org.robolectric.util.ReflectionHelpers.setField(tab, "dead", true);
        if (refusal.equals("unselected")) org.robolectric.util.ReflectionHelpers.setField(host, "presentedId", "another");
        if (refusal.equals("replaced")) ((java.util.Map<?, ?>) org.robolectric.util.ReflectionHelpers.getField(host, "tabs")).clear();
        handoff(host, tab, "smsto:+15555550100", !refusal.equals("no-tap"));
        assertNull(refusal, org.robolectric.Shadows.shadowOf(host.activity).getNextStartedActivity());
      } finally { ((android.webkit.WebView) org.robolectric.util.ReflectionHelpers.getField(tab, "web")).destroy(); }
    }
  }
  @Test public void appLinksOpenAsAFreshBrowsableViewOnlyForAHostThatTakesThem() {
    for (String raw : APP_LINKS) {
      assertTrue(raw, BrowserExternalLinkPolicy.appLink(raw, ROUTES));
      assertFalse(raw, BrowserExternalHandoff.external(raw, HOST));
      assertNull(raw, BrowserExternalHandoff.intentFor(raw, OWNER, HOST));
      assertTrue(raw, BrowserExternalHandoff.external(raw, APP_HOST));
      Intent intent = BrowserExternalHandoff.intentFor(raw, OWNER, APP_HOST);
      assertNotNull(raw, intent);
      assertEquals(Intent.ACTION_VIEW, intent.getAction()); assertEquals(raw, intent.getDataString());
      assertTrue(intent.hasCategory(Intent.CATEGORY_BROWSABLE)); assertEquals(1, intent.getCategories().size());
      assertNull(intent.getComponent()); assertNull(intent.getSelector());
      assertNull(intent.getPackage()); assertNull(intent.getExtras());
      assertNull(intent.getClipData()); assertEquals(0, intent.getFlags());
    }
  }
  @Test public void appLinksNeverCarryWebBrowserHostOrMalformedSchemes() {
    for (String raw : new String[] {"http://example.invalid/", "https://example.invalid/", "about:blank",
        "blob:https://example.invalid/id", "data:text/html,review", "file:///sdcard/review", "content://private/item",
        "javascript:alert(1)", "JavaScript:alert(1)", "filesystem:https://example.invalid/temporary/review",
        "ws://example.invalid/", "wss://example.invalid/", "chrome://settings", "android-app://example.other/https/review",
        "intent:#Intent;end", "market://details?id=example.other", "owner://private", "OWNER://private",
        "1review:open", "-review:open", "re view:open", ":open", "review", "", "whatsapp://send?text=a\nb",
        "whatsapp://send?text=" + "a".repeat(4096)}) {
      assertFalse(raw, BrowserExternalLinkPolicy.appLink(raw, ROUTES));
      Intent intent = BrowserExternalHandoff.intentFor(raw, OWNER, APP_HOST);
      if (BrowserExternalHandoff.external(raw, APP_HOST))
        assertTrue(raw, BrowserExternalLinkPolicy.external(raw));
      else assertNull(raw, intent);
    }
    assertNull(BrowserExternalHandoff.intentFor("intent://private/#Intent;scheme=owner;end", OWNER, APP_HOST));
    assertNull(BrowserExternalHandoff.intentFor("intent://review/#Intent;scheme=javascript;end", OWNER, APP_HOST));
    assertEquals(Intent.ACTION_DIAL, BrowserExternalHandoff.intentFor("tel:+15555550100", OWNER, APP_HOST).getAction());
  }
  @Test public void tappedAppLinkOpensAnotherAppButNeverThisHostOrWithoutATap() throws Exception {
    String raw = "whatsapp://send?text=Review";
    for (String route : new String[] {"other", "own", "untapped", "not-taken"}) {
      Host host = new Host(route.equals("not-taken") ? HOST : APP_HOST); Object tab = tab(host);
      try {
        if (route.equals("own")) {
          android.content.pm.ResolveInfo own = new android.content.pm.ResolveInfo(); own.activityInfo = new android.content.pm.ActivityInfo(); own.activityInfo.packageName = host.activity.getPackageName(); own.activityInfo.name = "ReviewTarget";
          org.robolectric.Shadows.shadowOf(host.activity.getPackageManager()).addResolveInfoForIntent(BrowserExternalHandoff.intentFor(raw, host.activity.getPackageName(), APP_HOST), own);
        }
        handoff(host, tab, raw, !route.equals("untapped"));
        Intent opened = org.robolectric.Shadows.shadowOf(host.activity).getNextStartedActivity();
        if (route.equals("other")) {
          assertNotNull(opened); assertEquals(Intent.ACTION_VIEW, opened.getAction()); assertEquals(raw, opened.getDataString());
          assertNull(opened.getComponent()); assertNull(opened.getPackage()); assertEquals(0, opened.getFlags());
        } else assertNull(route, opened);
      } finally { ((android.webkit.WebView) org.robolectric.util.ReflectionHelpers.getField(tab, "web")).destroy(); }
    }
  }
  @Test public void untappedAppLinkStaysSilentOnLivePageWhileSystemOrBlankStillNotifies() throws Exception {
    String blocked = "Blocked a link to another app that opened without a tap.";
    String appLink = "whatsapp://send?text=Review";
    for (String mode : new String[] {"committed-app", "started-app", "blank-app", "errored-app", "committed-sms", "committed-intent"}) {
      Host host = new Host(APP_HOST); Object tab = tab(host);
      try {
        if (mode.startsWith("committed-") || mode.equals("errored-app"))
          org.robolectric.util.ReflectionHelpers.setField(tab, "committed", true);
        if (mode.equals("started-app"))
          org.robolectric.util.ReflectionHelpers.setField(tab, "documentStarted", true);
        if (mode.equals("errored-app"))
          org.robolectric.util.ReflectionHelpers.setField(tab, "error", "Page could not load.");
        String uri = mode.equals("committed-sms") ? "smsto:+15555550100"
            : mode.equals("committed-intent") ? "intent://review/#Intent;scheme=https;end" : appLink;
        handoff(host, tab, uri, false);
        assertNull(mode, org.robolectric.Shadows.shadowOf(host.activity).getNextStartedActivity());
        if (mode.equals("committed-app") || mode.equals("started-app")) {
          assertEquals(mode, java.util.List.of(), host.notices);
        } else {
          assertEquals(mode, java.util.List.of(blocked), host.notices);
        }
      } finally { ((android.webkit.WebView) org.robolectric.util.ReflectionHelpers.getField(tab, "web")).destroy(); }
    }
  }
}
