// spec/os/android/passwords/autofill.md, "A form with a card box is never a sign-in"
package ai.eliza.plugins.securestore.nativeonly;

public final class PaymentCardNumber {
  private PaymentCardNumber() {}

  public static final int MIN_DIGITS = 12, MAX_DIGITS = 19;

  public static String digitsOf(String input) {
    if (input == null) return null;
    StringBuilder digits = new StringBuilder(MAX_DIGITS);
    for (int i = 0; i < input.length(); i++) {
      char c = input.charAt(i);
      if (c >= '0' && c <= '9') digits.append(c);
      else if (c != ' ' && c != '-' && c != '\u00A0') return null;
    }
    return digits.toString();
  }

  public static boolean valid(String input) { return passesLuhn(digitsOf(input)); }

  static boolean passesLuhn(String digits) {
    if (digits == null || digits.length() < MIN_DIGITS || digits.length() > MAX_DIGITS) return false;
    int sum = 0;
    boolean alternate = false;
    for (int i = digits.length() - 1; i >= 0; i--) {
      char c = digits.charAt(i);
      if (c < '0' || c > '9') return false;
      int n = c - '0';
      if (alternate) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alternate = !alternate;
    }
    return sum % 10 == 0;
  }
}
