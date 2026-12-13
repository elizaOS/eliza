// spec/os/signIn/credential.md, "Story: Confirm it is me before a billing change"
package ai.eliza.plugins.signin;

import ai.eliza.plugins.signin.CredentialPolicy.Account;
import ai.eliza.plugins.signin.CredentialPolicy.RefreshAnswer;
import ai.eliza.plugins.signin.CredentialPolicy.Session;
import ai.eliza.plugins.signin.DeviceCredentialStore.SessionRead;
import ai.eliza.plugins.signin.DeviceKeyClient.Answer;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class AccountSession {
  public static final String REFRESH = "/api/v1/auth/refresh";
  public static final long WAIT_MS = DeviceKeyClient.CONNECT_TIMEOUT_MS + DeviceKeyClient.READ_TIMEOUT_MS;

  private record Tokens(int version, String access, String refresh) {
    @Override public String toString() { return "Tokens[version=" + version + "]"; }
  }

  private record Rotated(String access, String refresh, long accessExpiresAt) {
    @Override public String toString() { return "Rotated[accessExpiresAt=" + accessExpiresAt + "]"; }
  }

  private final DeviceCredentialStore store;
  private final DeviceKeyClient client;
  private Tokens tokens;
  private CompletableFuture<Tokens> inFlight;

  public AccountSession(DeviceCredentialStore store, DeviceKeyClient client) {
    this.store = store;
    this.client = client;
  }

  public synchronized boolean grant(Account account, String accessToken, String refreshToken, long accessExpiresAt) {
    if (!store.grantSession(account, accessExpiresAt) || !(store.session() instanceof Session.Held held)) return false;
    retireRefresh();
    tokens = new Tokens(held.version(), accessToken, refreshToken);
    return true;
  }

  public synchronized void drop() {
    retireRefresh();
    tokens = null;
    store.dropSession();
  }

  public synchronized void dropIfCurrent(String rejected) {
    if (rejected != null && rejected.equals(bound())) drop();
  }

  public String accessToken() {
    CompletableFuture<Tokens> mine = null, theirs = null;
    Tokens refreshing = null;
    synchronized (this) {
      SessionRead read = store.readSession();
      switch (read) {
        case USABLE -> { return bound(); }
        case NONE -> { retireRefresh(); tokens = null; return null; }
        case AWAIT_REFRESH -> theirs = inFlight;
        case START_REFRESH -> {
          mine = inFlight = new CompletableFuture<>();
          refreshing = tokens;
        }
        default -> throw new IllegalStateException(read.name());
      }
    }
    if (mine == null) return theirs == null ? null : await(theirs);
    if (refreshing == null) {
      return finish(mine, new RefreshAnswer.Refused(), null);
    }
    Answer<Rotated> answer = client.ask("POST", REFRESH, null, "{\"refreshToken\":" + CredentialJson.quote(refreshing.refresh()) + "}", 200,
      body -> new Rotated(CredentialJson.text(body, "accessToken"), CredentialJson.text(body, "refreshToken"), CredentialJson.whole(body, "accessExpiresAt")));
    if (answer instanceof Answer.Answered<Rotated> answered) {
      Rotated rotated = answered.value();
      return finish(mine, new RefreshAnswer.Refreshed(rotated.accessExpiresAt()), new Tokens(refreshing.version(), rotated.access(), rotated.refresh()));
    } else if (answer instanceof Answer.Refused<Rotated> refused && !refused.retryable()) {
      return finish(mine, new RefreshAnswer.Refused(), null);
    }
    return finish(mine, new RefreshAnswer.Unanswered(), refreshing);
  }

  private void retireRefresh() {
    if (inFlight != null) inFlight.complete(null);
    inFlight = null;
  }

  private synchronized String finish(CompletableFuture<Tokens> mine, RefreshAnswer answer, Tokens next) {
    if (inFlight != mine) return null;
    inFlight = null;
    if (store.refreshAnswered(answer) != DeviceCredentialStore.Outcome.ACCEPTED) {
      mine.complete(null);
      return null;
    }
    tokens = next;
    String access = store.sessionUsable() ? bound() : null;
    mine.complete(access == null ? null : next);
    return access;
  }

  private String await(CompletableFuture<Tokens> theirs) {
    Tokens refreshed;
    try {
      refreshed = theirs.get(WAIT_MS, TimeUnit.MILLISECONDS);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
      return null;
    } catch (ExecutionException | TimeoutException unfinished) {
      return null;
    }
    synchronized (this) { return refreshed != null && refreshed == tokens && store.sessionUsable() ? bound() : null; }
  }

  private String bound() {
    if (tokens != null && store.session() instanceof Session.Held held && held.version() == tokens.version()) return tokens.access();
    tokens = null;
    return null;
  }
}
