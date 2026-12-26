package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.KnownSecretRedactor;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardRecords;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public final class KnownSecretRedactorTest {

  @Test public void redactsFiveHundredPlusSecretsInSinglePass() {
    List<String> secrets = new ArrayList<>();
    for (int i = 0; i < 550; i++) {
      secrets.add("SecretPass_" + i + "_xK9!qZ");
    }
    secrets.add("unicode-pässwörd-秘密-99");
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(secrets);
    assertTrue(redactor.secretCount() >= 551);

    StringBuilder payload = new StringBuilder();
    payload.append("Normal log line without secrets. ");
    payload.append("First=").append(secrets.get(0)).append(" ");
    payload.append("Middle=").append(secrets.get(275)).append(" ");
    payload.append("Last=").append(secrets.get(549)).append(" ");
    payload.append("Uni=").append("unicode-pässwörd-秘密-99").append(" end.");

    KnownSecretRedactor.RedactionResult result = redactor.redact(payload.toString());
    assertEquals(4, result.replacementCount());
    assertFalse(result.redacted().contains(secrets.get(0)));
    assertFalse(result.redacted().contains(secrets.get(275)));
    assertFalse(result.redacted().contains(secrets.get(549)));
    assertFalse(result.redacted().contains("unicode-pässwörd-秘密-99"));
    assertTrue(result.redacted().contains("Normal log line without secrets."));
    assertTrue(result.redacted().contains(KnownSecretRedactor.DEFAULT_PLACEHOLDER));
  }

  @Test public void redactsReformattedCreditCardsAndAccountNumbers() {
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(Arrays.asList(
      "4532148803436467",
      "0098 7654 3210"
    ));

    String spaced = "Pay with 4532 1488 0343 6467 now";
    KnownSecretRedactor.RedactionResult r1 = redactor.redact(spaced);
    assertEquals("Pay with [REDACTED_SECRET] now", r1.redacted());
    assertEquals(1, r1.replacementCount());

    String dashed = "Card: 4532-1488-0343-6467 and acct 0098-7654-3210.";
    KnownSecretRedactor.RedactionResult r2 = redactor.redact(dashed);
    assertEquals("Card: [REDACTED_SECRET] and acct [REDACTED_SECRET].", r2.redacted());
    assertEquals(2, r2.replacementCount());

    String dotted = "4532.1488.0343.6467";
    KnownSecretRedactor.RedactionResult r3 = redactor.redact(dotted);
    assertEquals("[REDACTED_SECRET]", r3.redacted());
    assertEquals(1, r3.replacementCount());

    // Non-separator words between digits must not falsely match.
    String splitByWords = "4532 hello 1488 world 0343 6467";
    KnownSecretRedactor.RedactionResult r4 = redactor.redact(splitByWords);
    assertEquals(splitByWords, r4.redacted());
    assertEquals(0, r4.replacementCount());
  }

  @Test public void enforcesWordBoundaryGuardForShortSecrets() {
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(Arrays.asList(
      "4829",
      "aB3$9x",
      "LongSecretValue123"
    ));

    // Short PIN inside alphanumeric tokens must NOT be redacted.
    String safeText = "order48291 ref_aB3$9x2 abc4829def 148290";
    KnownSecretRedactor.RedactionResult untouched = redactor.redact(safeText);
    assertEquals(safeText, untouched.redacted());
    assertEquals(0, untouched.replacementCount());

    // Standalone / punctuation-delimited short PIN MUST be redacted.
    String delimited = "My PIN is 4829, code=(aB3$9x), and embeddedLongSecretValue123tail";
    KnownSecretRedactor.RedactionResult matched = redactor.redact(delimited);
    assertEquals("My PIN is [REDACTED_SECRET], code=([REDACTED_SECRET]), and embedded[REDACTED_SECRET]tail", matched.redacted());
    assertEquals(3, matched.replacementCount());
  }

  @Test public void compilesFromMultiTypeVaultEntriesAndSupportsIndexedPlaceholders() throws Exception {
    JSONArray passwords = new JSONArray();
    passwords.put(new JSONObject()
      .put("id", "p1")
      .put("label", "Mail")
      .put("username", "ada@example.com")
      .put("password", "hunter2-strong-pass")
      .put("notes", "backup line\nREC-9988-7766")
      .put("recoveryCodes", new JSONArray().put("RCV-ALPHA-001"))
      .put("apiKeys", new JSONArray().put("sk-live-secret-token-999")));

    JSONArray cards = new JSONArray();
    PaymentCardRecords.putCardRecord(cards, null, new PaymentCardRecords.CardInput(
      "Personal Visa", "4532 1488 0343 6464", "Ada Lovelace", 12, 2029, "94105",
      "739", "8412", "123 Market St", "San Francisco", "CA", "US",
      "vault-card-note-secret", Collections.singletonList("CARD-REC-4455"), null, null), 1000L);

    KnownSecretRedactor redactor = KnownSecretRedactor.compileFromVaults(passwords, cards);
    String input = "pw=hunter2-strong-pass card=4532-1488-0343-6464 pin:8412 key=sk-live-secret-token-999 rec=RCV-ALPHA-001 note=REC-9988-7766 cardrec=CARD-REC-4455";
    KnownSecretRedactor.RedactionResult result = redactor.redact(input, i -> "__ELIZA_VAULT_SECRET_" + i + "__");
    assertEquals(7, result.replacementCount());
    assertFalse(result.redacted().contains("hunter2-strong-pass"));
    assertFalse(result.redacted().contains("4532-1488-0343-6464"));
    assertFalse(result.redacted().contains("8412"));
    assertFalse(result.redacted().contains("sk-live-secret-token-999"));
    assertFalse(result.redacted().contains("RCV-ALPHA-001"));
    assertFalse(result.redacted().contains("REC-9988-7766"));
    assertFalse(result.redacted().contains("CARD-REC-4455"));
    assertTrue(result.redacted().contains("__ELIZA_VAULT_SECRET_1__"));
    assertTrue(result.redacted().contains("__ELIZA_VAULT_SECRET_7__"));
  }

  @Test public void handlesEmptyAndLockedVaultAndInvalidatesCacheOnChanges() throws Exception {
    KnownSecretRedactor empty = KnownSecretRedactor.compile(Collections.emptyList());
    assertTrue(empty.isEmpty());
    KnownSecretRedactor.RedactionResult unchanged = empty.redact("hello world");
    assertEquals("hello world", unchanged.redacted());
    assertEquals(0, unchanged.replacementCount());
    assertEquals("", empty.redact(null).redacted());

    KnownSecretRedactor.Cache cache = new KnownSecretRedactor.Cache();
    AtomicInteger compiles = new AtomicInteger(0);
    JSONArray passV1 = new JSONArray().put(new JSONObject().put("password", "first-secret-1111"));
    JSONArray passV2 = new JSONArray().put(new JSONObject().put("password", "second-secret-2222"));

    KnownSecretRedactor r1 = cache.getOrCompile(1, 0, 1, () -> {
      compiles.incrementAndGet();
      return new KnownSecretRedactor.VaultSnapshot(passV1, new JSONArray());
    });
    assertTrue(cache.isCached());
    assertEquals(1, compiles.get());
    assertEquals("[REDACTED_SECRET]", r1.redact("first-secret-1111").redacted());

    // Cache hit when versions and owner generation are unchanged.
    cache.getOrCompile(1, 0, 1, () -> {
      compiles.incrementAndGet();
      return new KnownSecretRedactor.VaultSnapshot(passV1, new JSONArray());
    });
    assertEquals(1, compiles.get());

    // Revision change triggers recompile.
    KnownSecretRedactor r2 = cache.getOrCompile(2, 0, 1, () -> {
      compiles.incrementAndGet();
      return new KnownSecretRedactor.VaultSnapshot(passV2, new JSONArray());
    });
    assertEquals(2, compiles.get());
    assertEquals("first-secret-1111", r2.redact("first-secret-1111").redacted());
    assertEquals("[REDACTED_SECRET]", r2.redact("second-secret-2222").redacted());

    // Owner/admission change triggers recompile.
    cache.getOrCompile(2, 0, 2, () -> {
      compiles.incrementAndGet();
      return new KnownSecretRedactor.VaultSnapshot(passV2, new JSONArray());
    });
    assertEquals(3, compiles.get());

    // Lock invalidates cached trie completely.
    cache.invalidate();
    assertFalse(cache.isCached());
  }

  private static String own(KnownSecretRedactor redactor, String text) {
    return redactor.redactPassage(new KnownSecretRedactor.Passage(text, true)).redacted();
  }

  // spec/os/android/passwords/vault.md, "Page text matches a saved secret exactly, and my own words also match it loosely near a password cue"
  @Test public void ownWordsMatchLooselyNearACueAndPagesOnlyExactly() {
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(List.of("Sunshine", "Rex-1943!", "482913", "Sam12"));
    String mark = KnownSecretRedactor.DEFAULT_PLACEHOLDER;

    assertEquals("my password is " + mark, own(redactor, "my password is sunshine"));
    assertEquals("the password is " + mark + ".", own(redactor, "the password is S u n s h i n e."));
    assertEquals("Passcode: " + mark + " okay", own(redactor, "Passcode: S-U-N-S-H-I-N-E okay"));
    assertEquals(mark + " is what I use to log in", own(redactor, "sun shine is what I use to log in"));
    assertEquals("My sign-in is " + mark, own(redactor, "My sign-in is rex 1943"));
    assertEquals("the PIN is " + mark, own(redactor, "the PIN is 48 29 13"));
    assertEquals("It is " + mark, own(redactor, "It is Sunshine"));

    for (String unchanged : List.of(
        "sunshine all week, they say",
        "my password is not working",
        "my password is sunshines",
        "my password is sam 12",
        "my password is lost so please call the front desk at the new sunshine pharmacy",
        "spinning in the sunshine")) assertEquals(unchanged, own(redactor, unchanged));

    KnownSecretRedactor underscored = KnownSecretRedactor.compile(List.of("_hunter2_", "secret1_", "_pass123"));
    assertEquals("my password is _" + mark + "_", own(underscored, "my password is _HUNTER2_"));
    assertEquals("my password is " + mark + "_", own(underscored, "my password is SECRET 1_"));
    assertEquals("my password is _" + mark, own(underscored, "my password is _PASS 123"));
    assertEquals("my password is HUNTER22", own(underscored, "my password is HUNTER22"));

    String page = "Forgot your password? Visit SUNSHINE Pharmacy, 482 913 Main Street, to sign in.";
    assertEquals(page, redactor.redactPassage(new KnownSecretRedactor.Passage(page, false)).redacted());
    assertEquals(page, redactor.redact(page).redacted());
    assertEquals("Open " + mark + " now", redactor.redactPassage(new KnownSecretRedactor.Passage("Open Sunshine now", false)).redacted());
  }

  // spec/os/android/passwords/vault.md, "Page text matches a saved secret exactly, and my own words also match it loosely near a password cue"
  @Test public void ownWordsKeepCardDigitsMarksAndTheWordPasswordItself() {
    String mark = KnownSecretRedactor.DEFAULT_PLACEHOLDER;
    KnownSecretRedactor card = KnownSecretRedactor.compile(List.of("4532148803436464", "ELIZA_SECRET_1"));
    for (boolean ownWords : new boolean[]{true, false})
      assertEquals("card " + mark + " 12/29",
          card.redactPassage(new KnownSecretRedactor.Passage("card 4532 1488 0343 6464 12/29", ownWords)).redacted());
    assertEquals("password __ELIZA_SECRET_1__", own(card, "password __ELIZA_SECRET_1__"));

    KnownSecretRedactor marked = KnownSecretRedactor.compile(List.of("REDACTED", "Redacted Secret", "737"));
    for (boolean ownWords : new boolean[]{true, false})
      assertEquals("password is " + mark + " and " + mark + ", code 737",
          marked.redactPassage(new KnownSecretRedactor.Passage("password is " + mark + " and REDACTED, code 737", ownWords)).redacted());

    KnownSecretRedactor weak = KnownSecretRedactor.compile(List.of("MyPassword"));
    assertEquals("I forgot my password", own(weak, "I forgot my password"));
    assertEquals("the password is " + mark, own(weak, "the password is my password"));
  }

  @Test
  public void preservesElizaPlaceholdersAndEnforcesDigitBoundaries() {
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(List.of(
        "SECRET",
        "ELIZA",
        "CONTACT",
        "12345678"
    ));

    String input = "Keep __ELIZA_SECRET_12345678_1__ and __ELIZA_CONTACT_deadbeef_2__ intact, "
        + "ignore longer 9123456780 and 123456789, "
        + "but redact SECRET, ELIZA, CONTACT, and 1234-5678.";
    KnownSecretRedactor.RedactionResult res = redactor.redact(input);

    assertTrue(res.redacted().contains("__ELIZA_SECRET_12345678_1__"));
    assertTrue(res.redacted().contains("__ELIZA_CONTACT_deadbeef_2__"));
    assertTrue(res.redacted().contains("9123456780"));
    assertTrue(res.redacted().contains("123456789"));
    assertFalse(res.redacted().contains("1234-5678"));
    assertEquals(4, res.replacementCount());
  }

  @Test
  public void shorterDigitSecretStillRedactsWhenLongerSuffixMatchFailsBoundary() {
    KnownSecretRedactor redactor = KnownSecretRedactor.compile(List.of("12345678", "912345678"));

    KnownSecretRedactor.RedactionResult res = redactor.redact("ref 99-1234-5678 end");
    assertEquals("ref 99-[REDACTED_SECRET] end", res.redacted());
    assertEquals(1, res.replacementCount());

    assertEquals("ref [REDACTED_SECRET] end", redactor.redact("ref 9123-45678 end").redacted());
    assertEquals("ref 9123456780 end", redactor.redact("ref 9123456780 end").redacted());
  }
}
