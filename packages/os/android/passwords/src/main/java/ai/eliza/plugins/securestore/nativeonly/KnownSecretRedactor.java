// spec/os/android/passwords/vault.md, "Page text matches a saved secret exactly, and my own words also match it loosely near a password cue"
package ai.eliza.plugins.securestore.nativeonly;

import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.*;

/**
 * Pure-Java O(N) known-secret redactor combining:
 * <ul>
 *   <li>An in-memory Aho-Corasick automaton (flat 128-entry ASCII transition table + Map fallback
 *       for non-ASCII characters) with a word-boundary guard for short secrets (4-7 chars).</li>
 *   <li>A single-pass normalized digit-sequence Aho-Corasick automaton matching credit card and
 *       account numbers (&gt;= 8 digits) regardless of spaces, dashes, dots, or NBSP separators.</li>
 * </ul>
 *
 * <p>No Android framework dependencies: compiles and runs directly on a JVM as well as inside
 * Android's native vault custody. Raw secrets never cross the JS/WebView boundary.
 */
public final class KnownSecretRedactor {
  public static final String DEFAULT_PLACEHOLDER = "[REDACTED_SECRET]";
  public static final int MIN_SECRET_LENGTH = 4;
  public static final int SHORT_SECRET_MAX_LENGTH = 7;
  public static final int MIN_DIGIT_SECRET_LENGTH = 8;
  public static final int MIN_SPOKEN_LENGTH = 6, MAX_WORDS_FROM_CUE = 8;
  private static final int MAX_CONSECUTIVE_SEPARATORS = 3;
  private static final Pattern CUE = Pattern.compile(
      "(?<![\\p{L}\\p{N}])(?:pass[ -]?(?:word|code|phrase|key)|pin|log[ -]?in|sign[ -]?in)s?(?![\\p{L}\\p{N}])",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern PLACEHOLDER_PATTERN =
      Pattern.compile("__ELIZA_(?:SECRET|CONTACT)_(?:[0-9a-f]{8,}_)?\\d+__|" + Pattern.quote(DEFAULT_PLACEHOLDER));

  public record RedactionResult(String redacted, int replacementCount) {}
  public record Passage(String text, boolean ownWords) {}

  @FunctionalInterface
  public interface PlaceholderSupplier {
    String placeholder(int index);
  }

  private static final class AcNode {
    final int[] ascii = new int[128];
    Map<Character, Integer> extra;
    int fail;
    int ownMatchLength;
    int outLink = -1;

    AcNode() {
      Arrays.fill(ascii, -1);
    }

    int next(char c) {
      if (c < 128) return ascii[c];
      if (extra == null) return -1;
      Integer target = extra.get(c);
      return target == null ? -1 : target;
    }

    void put(char c, int state) {
      if (c < 128) {
        ascii[c] = state;
      } else {
        if (extra == null) extra = new HashMap<>(4);
        extra.put(c, state);
      }
    }
  }

  private static final class DigitNode {
    final int[] next = new int[10];
    int fail;
    int ownMatchLength;
    int outLink = -1;

    DigitNode() {
      Arrays.fill(next, -1);
    }
  }

  private final List<AcNode> textNodes;
  private final List<AcNode> spokenNodes;
  private final List<DigitNode> digitNodes;
  private final int secretCount;

  private KnownSecretRedactor(List<AcNode> textNodes, List<AcNode> spokenNodes, List<DigitNode> digitNodes, int secretCount) {
    this.textNodes = textNodes;
    this.spokenNodes = spokenNodes;
    this.digitNodes = digitNodes;
    this.secretCount = secretCount;
  }

  public static final KnownSecretRedactor EMPTY = new KnownSecretRedactor(Collections.emptyList(), Collections.emptyList(), Collections.emptyList(), 0);

  public boolean isEmpty() { return secretCount == 0; }
  public int secretCount() { return secretCount; }

  /** Compiles a redactor from raw secret strings. */
  public static KnownSecretRedactor compile(Collection<String> rawSecrets) {
    if (rawSecrets == null || rawSecrets.isEmpty()) return EMPTY;
    LinkedHashSet<String> exactSecrets = new LinkedHashSet<>();
    LinkedHashSet<String> digitSecrets = new LinkedHashSet<>();
    LinkedHashSet<String> spokenSecrets = new LinkedHashSet<>();
    for (String candidate : rawSecrets) {
      addCandidate(candidate, exactSecrets, digitSecrets);
      String spoken = candidate == null ? "" : Folded.of(candidate).text;
      if (spoken.length() >= MIN_SPOKEN_LENGTH) spokenSecrets.add(spoken);
    }
    if (exactSecrets.isEmpty() && digitSecrets.isEmpty()) return EMPTY;
    List<AcNode> ac = exactSecrets.isEmpty() ? Collections.emptyList() : buildTextAutomaton(exactSecrets);
    List<DigitNode> digits = digitSecrets.isEmpty() ? Collections.emptyList() : buildDigitAutomaton(digitSecrets);
    List<AcNode> spoken = spokenSecrets.isEmpty() ? Collections.emptyList() : buildTextAutomaton(spokenSecrets);
    return new KnownSecretRedactor(ac, spoken, digits, exactSecrets.size() + digitSecrets.size());
  }

  /** Compiles a redactor over decrypted password vault and payment card vault entries. */
  public static KnownSecretRedactor compileFromVaults(JSONArray passwordEntries, JSONArray cardEntries) {
    List<String> secrets = new ArrayList<>();
    extractPasswordVaultSecrets(passwordEntries, secrets);
    extractCardVaultSecrets(cardEntries, secrets);
    return compile(secrets);
  }

  public static void extractPasswordVaultSecrets(JSONArray entries, List<String> out) {
    if (entries == null || out == null) return;
    for (int i = 0; i < entries.length(); i++) {
      JSONObject entry = entries.optJSONObject(i);
      if (entry == null) continue;
      collectIfNonEmpty(entry.optString("password", ""), out);
      collectIfNonEmpty(entry.optString("totp", ""), out);
      collectIfNonEmpty(entry.optString("otpSecret", ""), out);
      collectIfNonEmpty(entry.optString("secret", ""), out);
      collectIfNonEmpty(entry.optString("apiKey", ""), out);
      collectNoteSecrets(entry.optString("notes", ""), out);
      collectArraySecrets(entry.optJSONArray("recoveryCodes"), out);
      collectArraySecrets(entry.optJSONArray("apiKeys"), out);
      collectExtraSecrets(entry.opt("extraSecrets"), out);
    }
  }

  public static void extractCardVaultSecrets(JSONArray entries, List<String> out) {
    if (entries == null || out == null) return;
    for (int i = 0; i < entries.length(); i++) {
      JSONObject entry = entries.optJSONObject(i);
      if (entry == null) continue;
      collectIfNonEmpty(entry.optString("cardNumber", ""), out);
      collectIfNonEmpty(entry.optString("pan", ""), out);
      collectIfNonEmpty(entry.optString("cvv", ""), out);
      collectIfNonEmpty(entry.optString("cvc", ""), out);
      collectIfNonEmpty(entry.optString("pin", ""), out);
      collectNoteSecrets(entry.optString("notes", ""), out);
      collectArraySecrets(entry.optJSONArray("recoveryCodes"), out);
      collectArraySecrets(entry.optJSONArray("apiKeys"), out);
      collectExtraSecrets(entry.opt("extraSecrets"), out);
    }
  }

  private static void collectIfNonEmpty(String value, List<String> out) {
    if (value != null && value.length() >= MIN_SECRET_LENGTH) out.add(value);
  }

  private static void collectNoteSecrets(String notes, List<String> out) {
    if (notes == null || notes.isEmpty()) return;
    String trimmed = notes.trim();
    if (trimmed.length() >= MIN_SECRET_LENGTH) out.add(trimmed);
    if (trimmed.indexOf('\n') >= 0 || trimmed.indexOf('\r') >= 0) {
      for (String line : trimmed.split("\\r?\\n")) {
        String clean = line.trim();
        if (clean.length() >= MIN_SECRET_LENGTH) out.add(clean);
      }
    }
  }

  private static void collectArraySecrets(JSONArray array, List<String> out) {
    if (array == null) return;
    for (int i = 0; i < array.length(); i++) {
      String value = array.optString(i, "");
      if (value != null) collectIfNonEmpty(value.trim(), out);
    }
  }

  private static void collectExtraSecrets(Object extra, List<String> out) {
    if (extra instanceof JSONArray array) {
      collectArraySecrets(array, out);
    } else if (extra instanceof JSONObject obj) {
      Iterator<String> keys = obj.keys();
      while (keys.hasNext()) {
        String key = keys.next();
        Object val = obj.opt(key);
        if (val instanceof String s) collectIfNonEmpty(s.trim(), out);
        else if (val instanceof JSONArray arr) collectArraySecrets(arr, out);
      }
    } else if (extra instanceof String s) {
      collectNoteSecrets(s, out);
    }
  }

  private static void addCandidate(String raw, Set<String> exactSecrets, Set<String> digitSecrets) {
    if (raw == null || raw.length() < MIN_SECRET_LENGTH) return;
    String digits = extractDigitOnlyIfNumeric(raw);
    if (digits != null && digits.length() >= MIN_DIGIT_SECRET_LENGTH) {
      digitSecrets.add(digits);
      return;
    }
    exactSecrets.add(raw);
  }

  /**
   * Returns digits-only projection when {@code raw} is a digit/separator sequence (such as a card
   * number or account number) with at least {@link #MIN_DIGIT_SECRET_LENGTH} digits.
   */
  private static String extractDigitOnlyIfNumeric(String raw) {
    StringBuilder digits = new StringBuilder(raw.length());
    for (int i = 0; i < raw.length(); i++) {
      char c = raw.charAt(i);
      if (c >= '0' && c <= '9') digits.append(c);
      else if (isDigitSeparator(c)) continue;
      else return null;
    }
    return digits.length() >= MIN_DIGIT_SECRET_LENGTH ? digits.toString() : null;
  }

  private static boolean isDigitSeparator(char c) {
    return c == ' ' || c == '-' || c == '.' || c == '\u00A0';
  }

  private static List<AcNode> buildTextAutomaton(Set<String> secrets) {
    List<AcNode> nodes = new ArrayList<>();
    nodes.add(new AcNode());
    for (String secret : secrets) {
      int state = 0;
      for (int i = 0; i < secret.length(); i++) {
        char c = secret.charAt(i);
        int next = nodes.get(state).next(c);
        if (next == -1) {
          next = nodes.size();
          nodes.add(new AcNode());
          nodes.get(state).put(c, next);
        }
        state = next;
      }
      AcNode leaf = nodes.get(state);
      if (secret.length() > leaf.ownMatchLength) leaf.ownMatchLength = secret.length();
    }
    ArrayDeque<Integer> queue = new ArrayDeque<>();
    AcNode root = nodes.get(0);
    for (int c = 0; c < 128; c++) {
      int child = root.ascii[c];
      if (child != -1) {
        nodes.get(child).fail = 0;
        queue.add(child);
      } else {
        root.ascii[c] = 0;
      }
    }
    if (root.extra != null) {
      for (int child : root.extra.values()) {
        nodes.get(child).fail = 0;
        queue.add(child);
      }
    }
    while (!queue.isEmpty()) {
      int current = queue.poll();
      AcNode node = nodes.get(current);
      for (int c = 0; c < 128; c++) {
        int child = node.ascii[c];
        if (child != -1) {
          int f = nodes.get(node.fail).ascii[c];
          AcNode childNode = nodes.get(child);
          childNode.fail = f;
          AcNode failNode = nodes.get(f);
          childNode.outLink = failNode.ownMatchLength > 0 ? f : failNode.outLink;
          queue.add(child);
        } else {
          node.ascii[c] = nodes.get(node.fail).ascii[c];
        }
      }
      if (node.extra != null) {
        for (Map.Entry<Character, Integer> entry : node.extra.entrySet()) {
          char ch = entry.getKey();
          int child = entry.getValue();
          int f = node.fail;
          while (f != 0 && nodes.get(f).next(ch) == -1) f = nodes.get(f).fail;
          int target = nodes.get(f).next(ch);
          if (target == -1) target = 0;
          AcNode childNode = nodes.get(child);
          childNode.fail = target;
          AcNode failNode = nodes.get(target);
          childNode.outLink = failNode.ownMatchLength > 0 ? target : failNode.outLink;
          queue.add(child);
        }
      }
    }
    return nodes;
  }

  private static List<DigitNode> buildDigitAutomaton(Set<String> digitSecrets) {
    List<DigitNode> nodes = new ArrayList<>();
    nodes.add(new DigitNode());
    for (String digits : digitSecrets) {
      int state = 0;
      for (int i = 0; i < digits.length(); i++) {
        int d = digits.charAt(i) - '0';
        int next = nodes.get(state).next[d];
        if (next == -1) {
          next = nodes.size();
          nodes.add(new DigitNode());
          nodes.get(state).next[d] = next;
        }
        state = next;
      }
      DigitNode leaf = nodes.get(state);
      if (digits.length() > leaf.ownMatchLength) leaf.ownMatchLength = digits.length();
    }
    ArrayDeque<Integer> queue = new ArrayDeque<>();
    DigitNode root = nodes.get(0);
    for (int d = 0; d < 10; d++) {
      int child = root.next[d];
      if (child != -1) {
        nodes.get(child).fail = 0;
        queue.add(child);
      } else {
        root.next[d] = 0;
      }
    }
    while (!queue.isEmpty()) {
      int current = queue.poll();
      DigitNode node = nodes.get(current);
      for (int d = 0; d < 10; d++) {
        int child = node.next[d];
        if (child != -1) {
          int f = nodes.get(node.fail).next[d];
          DigitNode childNode = nodes.get(child);
          childNode.fail = f;
          DigitNode failNode = nodes.get(f);
          childNode.outLink = failNode.ownMatchLength > 0 ? f : failNode.outLink;
          queue.add(child);
        } else {
          node.next[d] = nodes.get(node.fail).next[d];
        }
      }
    }
    return nodes;
  }

  /** Redacts all known secrets using {@link #DEFAULT_PLACEHOLDER}. */
  public RedactionResult redact(String text) {
    return redact(text, index -> DEFAULT_PLACEHOLDER);
  }

  public RedactionResult redactPassage(Passage passage) {
    return redact(passage.text(), passage.ownWords(), index -> DEFAULT_PLACEHOLDER);
  }

  /** Redacts all known secrets using a caller-supplied placeholder supplier. */
  public RedactionResult redact(String text, PlaceholderSupplier placeholders) {
    return redact(text, false, placeholders);
  }

  private RedactionResult redact(String text, boolean ownWords, PlaceholderSupplier placeholders) {
    if (text == null || text.isEmpty() || isEmpty()) {
      return new RedactionResult(text == null ? "" : text, 0);
    }
    PlaceholderSupplier supplier = placeholders == null ? (i -> DEFAULT_PLACEHOLDER) : placeholders;
    List<int[]> blocked = collectPlaceholderRanges(text);
    List<int[]> spans = new ArrayList<>();
    if (!textNodes.isEmpty()) scanText(text, blocked, spans);
    if (ownWords && !spokenNodes.isEmpty()) scanSpoken(text, blocked, spans);
    if (!digitNodes.isEmpty()) scanNormalizedDigits(text, blocked, spans);
    if (spans.isEmpty()) return new RedactionResult(text, 0);

    spans.sort((a, b) -> a[0] != b[0] ? Integer.compare(a[0], b[0]) : Integer.compare(b[1], a[1]));
    StringBuilder out = new StringBuilder(text.length());
    int cursor = 0;
    int count = 0;
    int idx = 0;
    while (idx < spans.size()) {
      int start = spans.get(idx)[0];
      int end = spans.get(idx)[1];
      idx++;
      while (idx < spans.size() && spans.get(idx)[0] < end) {
        if (spans.get(idx)[1] > end) end = spans.get(idx)[1];
        idx++;
      }
      if (start > cursor) out.append(text, cursor, start);
      count++;
      out.append(supplier.placeholder(count));
      cursor = end;
    }
    if (cursor < text.length()) out.append(text, cursor, text.length());
    return new RedactionResult(out.toString(), count);
  }

  private static List<int[]> collectPlaceholderRanges(String text) {
    if (!text.contains("__ELIZA_") && !text.contains(DEFAULT_PLACEHOLDER)) return Collections.emptyList();
    List<int[]> ranges = new ArrayList<>();
    Matcher matcher = PLACEHOLDER_PATTERN.matcher(text);
    while (matcher.find()) {
      ranges.add(new int[]{matcher.start(), matcher.end()});
    }
    return ranges;
  }

  private static boolean overlapsAny(int start, int end, List<int[]> ranges) {
    for (int i = 0; i < ranges.size(); i++) {
      int[] r = ranges.get(i);
      if (start < r[1] && r[0] < end) return true;
    }
    return false;
  }

  private void scanText(String text, List<int[]> blocked, List<int[]> spans) {
    scan(textNodes, text, (start, end) ->
        (end - start > SHORT_SECRET_MAX_LENGTH || hasWordBoundaries(text, start, end)) && claim(start, end, blocked, spans));
  }

  private void scanSpoken(String text, List<int[]> blocked, List<int[]> spans) {
    List<int[]> cues = new ArrayList<>();
    Matcher matcher = CUE.matcher(text);
    while (matcher.find()) cues.add(new int[]{matcher.start(), matcher.end()});
    if (cues.isEmpty()) return;
    Folded said = Folded.of(text);
    scan(spokenNodes, said.text, (from, to) -> {
      int start = said.positions[from], end = said.positions[to - 1] + 1;
      return standsAlone(text, start, end) && nearCue(text, start, end, cues) && claim(start, end, blocked, spans);
    });
  }

  private static boolean claim(int start, int end, List<int[]> blocked, List<int[]> spans) {
    if (!blocked.isEmpty() && overlapsAny(start, end, blocked)) return false;
    spans.add(new int[]{start, end});
    return true;
  }

  private static boolean nearCue(String text, int start, int end, List<int[]> cues) {
    for (int[] cue : cues) {
      if (cue[1] <= start && wordsBetween(text, cue[1], start) <= MAX_WORDS_FROM_CUE) return true;
      if (end <= cue[0] && wordsBetween(text, end, cue[0]) <= MAX_WORDS_FROM_CUE) return true;
    }
    return false;
  }

  private static int wordsBetween(String text, int from, int to) {
    int words = 0;
    boolean inside = false;
    for (int i = from; i < to && words <= MAX_WORDS_FROM_CUE; i++) {
      boolean word = isWordChar(text.charAt(i));
      if (word && !inside) words++;
      inside = word;
    }
    return words;
  }

  private record Folded(String text, int[] positions) {
    static Folded of(String raw) {
      StringBuilder folded = new StringBuilder(raw.length());
      int[] positions = new int[raw.length()];
      for (int i = 0; i < raw.length(); i++) {
        char c = raw.charAt(i);
        if (!Character.isLetterOrDigit(c)) continue;
        positions[folded.length()] = i;
        folded.append(Character.toLowerCase(Character.toUpperCase(c)));
      }
      return new Folded(folded.toString(), positions);
    }
  }

  private interface Candidate { boolean take(int start, int end); }

  private static void scan(List<AcNode> nodes, String text, Candidate candidate) {
    int state = 0;
    int len = text.length();
    for (int i = 0; i < len; i++) {
      char c = text.charAt(i);
      if (c < 128) {
        state = nodes.get(state).ascii[c];
      } else {
        while (state != 0 && nodes.get(state).next(c) == -1) state = nodes.get(state).fail;
        int next = nodes.get(state).next(c);
        state = next == -1 ? 0 : next;
      }
      AcNode current = nodes.get(state);
      int out = current.ownMatchLength > 0 ? state : current.outLink;
      while (out != -1) {
        AcNode matchNode = nodes.get(out);
        if (candidate.take(i - matchNode.ownMatchLength + 1, i + 1)) break;
        out = matchNode.outLink;
      }
    }
  }

  private static boolean hasWordBoundaries(String text, int start, int end) {
    if (start > 0 && isWordChar(text.charAt(start - 1))) return false;
    if (end < text.length() && isWordChar(text.charAt(end))) return false;
    return true;
  }

  private static boolean standsAlone(String text, int start, int end) {
    return (start == 0 || !Character.isLetterOrDigit(text.charAt(start - 1)))
        && (end == text.length() || !Character.isLetterOrDigit(text.charAt(end)));
  }

  private static boolean isWordChar(char c) {
    return Character.isLetterOrDigit(c) || c == '_';
  }

  private static boolean isAsciiDigit(char c) {
    return c >= '0' && c <= '9';
  }

  private void scanNormalizedDigits(String text, List<int[]> blocked, List<int[]> spans) {
    int len = text.length();
    int state = 0;
    int[] digitPositions = new int[Math.min(len, 64)];
    int runLen = 0;
    int sepRun = 0;
    for (int i = 0; i < len; i++) {
      char c = text.charAt(i);
      if (isAsciiDigit(c)) {
        sepRun = 0;
        if (runLen == digitPositions.length) {
          digitPositions = Arrays.copyOf(digitPositions, Math.min(len, digitPositions.length * 2));
        }
        digitPositions[runLen++] = i;
        state = digitNodes.get(state).next[c - '0'];
        DigitNode current = digitNodes.get(state);
        int out = current.ownMatchLength > 0 ? state : current.outLink;
        while (out != -1) {
          int matchLen = digitNodes.get(out).ownMatchLength;
          if (matchLen <= runLen) {
            boolean nextIsDigit = (i + 1 < len) && isAsciiDigit(text.charAt(i + 1));
            if (!nextIsDigit) {
              int start = digitPositions[runLen - matchLen];
              boolean prevIsDigit = (start > 0) && isAsciiDigit(text.charAt(start - 1));
              int end = i + 1;
              if (!prevIsDigit && (blocked.isEmpty() || !overlapsAny(start, end, blocked))) {
                spans.add(new int[]{start, end});
                break;
              }
            }
          }
          out = digitNodes.get(out).outLink;
        }
      } else if (runLen > 0 && isDigitSeparator(c) && ++sepRun <= MAX_CONSECUTIVE_SEPARATORS) {
        // Allowed separator inside a digit run; keep automaton state.
      } else {
        state = 0;
        runLen = 0;
        sepRun = 0;
      }
    }
  }

  /**
   * Revision/lock/owner-aware cache for native vault integration and pure JVM testing.
   * Any revision change, lock, or owner/admission generation bump invalidates the compiled trie.
   */
  public static final class Cache {
    private KnownSecretRedactor compiled;
    private long passwordVersion = -1;
    private long cardVersion = -1;
    private long ownerGeneration = -1;

    public synchronized void invalidate() {
      compiled = null;
      passwordVersion = -1;
      cardVersion = -1;
      ownerGeneration = -1;
    }

    public synchronized boolean isCached() {
      return compiled != null;
    }

    public synchronized KnownSecretRedactor getOrCompile(long passVer, long cardVer, long ownerGen,
        VaultSnapshotSupplier supplier) throws Exception {
      if (compiled != null && passwordVersion == passVer && cardVersion == cardVer && ownerGeneration == ownerGen) {
        return compiled;
      }
      VaultSnapshot snapshot = supplier.read();
      compiled = compileFromVaults(snapshot.passwordEntries(), snapshot.cardEntries());
      passwordVersion = passVer;
      cardVersion = cardVer;
      ownerGeneration = ownerGen;
      return compiled;
    }
  }

  public record VaultSnapshot(JSONArray passwordEntries, JSONArray cardEntries) {}

  @FunctionalInterface
  public interface VaultSnapshotSupplier {
    VaultSnapshot read() throws Exception;
  }
}
