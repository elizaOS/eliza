// spec/os/android/passwords/vault.md, "A held draft opens one editor once and expires"
package ai.eliza.plugins.passwords;

import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

public final class EditorDrafts {
  public enum Kind { PASSWORD, CARD_NUMBER }
  public static final long TTL_MILLIS = 120_000;
  public static final int MAX_LENGTH = 16_384;
  private final LongSupplier clock;
  private final SecureRandom random;
  private Held held;

  private record Held(String reference, Kind kind, char[] value, long created, BooleanSupplier stillCurrent) {
    boolean valid(long now) { return now >= created && now - created < TTL_MILLIS; }
    void wipe() { Arrays.fill(value, '\0'); }
  }

  public EditorDrafts(LongSupplier clock, SecureRandom random) { this.clock = clock; this.random = random; }

  public synchronized String hold(Kind kind, char[] value, BooleanSupplier stillCurrent) {
    if (value == null || value.length == 0 || value.length > MAX_LENGTH) throw new IllegalArgumentException("Invalid editor draft");
    Held next = new Held(PasswordRequests.token(random), Objects.requireNonNull(kind), value.clone(), clock.getAsLong(), Objects.requireNonNull(stillCurrent));
    clear();
    held = next;
    return next.reference;
  }

  public char[] take(String reference, Kind kind) {
    Held taken;
    synchronized (this) {
      if (held == null || !held.reference.equals(reference)) return null;
      taken = held;
      held = null;
    }
    boolean current = false;
    try { current = taken.kind == kind && taken.stillCurrent.getAsBoolean() && taken.valid(clock.getAsLong()); }
    catch (RuntimeException unavailable) { current = false; }
    if (current) return taken.value;
    taken.wipe();
    return null;
  }

  public synchronized void dropExpired() { if (held != null && !held.valid(clock.getAsLong())) clear(); }

  public synchronized void clear() {
    if (held != null) held.wipe();
    held = null;
  }
}
