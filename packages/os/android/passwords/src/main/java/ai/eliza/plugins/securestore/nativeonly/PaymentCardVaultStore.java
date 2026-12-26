package ai.eliza.plugins.securestore.nativeonly;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import javax.crypto.*;
import org.json.*;

/**
 * Native-only payment card and multi-type secret custody. No methods on this class are exposed
 * through Capacitor. Uses the same AES-256-GCM frame format as {@link PasswordVaultStore} with
 * a distinct file, AAD, and Keystore alias.
 */
public class PaymentCardVaultStore {
  public static final int MAX_ENTRIES = PaymentCardRecords.MAX_ENTRIES;
  public static final int MAX_LABEL = PaymentCardRecords.MAX_LABEL, MAX_CARDHOLDER = PaymentCardRecords.MAX_CARDHOLDER, MAX_ZIP = PaymentCardRecords.MAX_ZIP;
  public static final int MAX_ADDRESS = PaymentCardRecords.MAX_ADDRESS, MAX_CITY = PaymentCardRecords.MAX_CITY, MAX_REGION = PaymentCardRecords.MAX_REGION, MAX_COUNTRY = PaymentCardRecords.MAX_COUNTRY;
  public static final int MAX_NOTES = PaymentCardRecords.MAX_NOTES, MAX_EXTRA_ITEMS = PaymentCardRecords.MAX_EXTRA_ITEMS, MAX_EXTRA_ITEM_LEN = PaymentCardRecords.MAX_EXTRA_ITEM_LEN;
  public static final int MIN_PAN_DIGITS = PaymentCardRecords.MIN_PAN_DIGITS, MAX_PAN_DIGITS = PaymentCardRecords.MAX_PAN_DIGITS;
  public static final int MIN_YEAR = PaymentCardRecords.MIN_YEAR, MAX_YEAR = PaymentCardRecords.MAX_YEAR;

  public static final class CardInput {
    final PaymentCardRecords.CardInput delegate;

    public CardInput(String label, String cardNumber, String cardholderName, int expiryMonth, int expiryYear,
        String billingZip, String cvv, String pin, String billingAddress, String billingCity,
        String billingRegion, String billingCountry, String notes, List<String> recoveryCodes,
        List<String> apiKeys, List<String> bindings) {
      this.delegate = new PaymentCardRecords.CardInput(label, cardNumber, cardholderName, expiryMonth, expiryYear,
        billingZip, cvv, pin, billingAddress, billingCity, billingRegion, billingCountry, notes,
        recoveryCodes, apiKeys, bindings);
    }

    public static CardInput basic(String label, String cardNumber, String cardholderName,
        int expiryMonth, int expiryYear, String billingZip) {
      return new CardInput(label, cardNumber, cardholderName, expiryMonth, expiryYear, billingZip,
        null, null, null, null, null, null, null, null, null, null);
    }
  }

  private final AtomicFile file;
  private final AtomicFile devicePolicyFile;
  private final String alias;
  private final boolean authenticationRequired, keepSecurityCode;
  private final PasswordVaultStore.KeyPolicy policy;
  private final byte[] aad;
  private final AtomicLong version = new AtomicLong(0);

  public PaymentCardVaultStore(File directory, String alias, byte[] aad, PasswordVaultStore.KeyPolicy policy, boolean keepSecurityCode) throws IOException {
    byte[] suffix = ":cards-v1".getBytes(StandardCharsets.UTF_8);
    this.aad = Arrays.copyOf(aad, aad.length + suffix.length);
    System.arraycopy(suffix, 0, this.aad, aad.length, suffix.length);
    if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("Card storage unavailable");
    this.devicePolicyFile = policy != null && policy.requiresDeviceUnlockOnly()
      ? new AtomicFile(new File(directory, "cards.device-unlocked-v1")) : null;
    this.file = new AtomicFile(new File(directory, "cards.enc"));
    this.alias = alias + ".cards";
    this.policy = policy;
    this.keepSecurityCode = keepSecurityCode;
    this.authenticationRequired = policy != null && !policy.requiresDeviceUnlockOnly();
  }

  public long mutationVersion() { return version.get(); }

  private void checkDevice() throws PasswordVaultStore.DeviceLocked {
    if (policy != null && policy.requiresDeviceUnlockOnly()) {
      policy.enforceDeviceUnlocked();
    }
  }

  private SecretKey key(boolean existing) throws Exception {
    synchronized (PaymentCardVaultStore.class) { return keyLocked(existing); }
  }

  private SecretKey keyLocked(boolean existing) throws Exception {
    checkDevice();
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
    keys.load(null);
    boolean orphanDeviceKey = devicePolicyFile != null && !existing && !exists()
      && !devicePolicyFile.getBaseFile().exists()
      && !new File(devicePolicyFile.getBaseFile().getPath() + ".bak").exists();
    if (keys.containsAlias(alias) && orphanDeviceKey) keys.deleteEntry(alias);
    if (keys.containsAlias(alias)) {
      SecretKey key = (SecretKey) keys.getKey(alias, null);
      android.security.keystore.KeyInfo info = (android.security.keystore.KeyInfo) SecretKeyFactory
        .getInstance(key.getAlgorithm(), "AndroidKeyStore").getKeySpec(key, android.security.keystore.KeyInfo.class);
      if (policy != null && policy.requiresDeviceUnlockOnly() && info.isUserAuthenticationRequired())
        throw new IOException("Card key authentication policy mismatch");
      if (authenticationRequired && (!info.isUserAuthenticationRequired()
          || info.getUserAuthenticationValidityDurationSeconds() != policy.validitySeconds))
        throw new IOException("Card key authentication policy mismatch");
      if (authenticationRequired && android.os.Build.VERSION.SDK_INT >= 30
          && info.getUserAuthenticationType() != policy.authenticators())
        throw new IOException("Card key authenticator policy mismatch");
      if (devicePolicyFile != null) verifyDeviceKeyProvenance(key);
      return key;
    }
    if (existing || exists() || (devicePolicyFile != null
        && (devicePolicyFile.getBaseFile().exists() || new File(devicePolicyFile.getBaseFile().getPath() + ".bak").exists())))
      throw new PasswordVaultStore.KeyLost();
    KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
    KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setRandomizedEncryptionRequired(true);
    if (authenticationRequired) {
      spec.setUserAuthenticationRequired(true);
      if (android.os.Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(policy.validitySeconds, policy.authenticators());
      else spec.setUserAuthenticationValidityDurationSeconds(policy.validitySeconds);
    }
    boolean platformDeviceLock = android.os.Build.VERSION.SDK_INT >= 35;
    if (authenticationRequired || devicePolicyFile == null || platformDeviceLock) spec.setUnlockedDeviceRequired(true);
    generator.init(spec.build());
    SecretKey generated = generator.generateKey();
    if (devicePolicyFile != null) {
      FileOutputStream output = null;
      try {
        byte[] marker = PasswordVaultFrame.seal(generated, devicePolicyAad(), devicePolicyValue(platformDeviceLock));
        output = devicePolicyFile.startWrite();
        output.write(marker);
        devicePolicyFile.finishWrite(output);
        verifyDeviceKeyProvenance(generated);
      } catch (Exception failure) {
        if (output != null) devicePolicyFile.failWrite(output);
        try { keys.deleteEntry(alias); } catch (Exception cleanup) { failure.addSuppressed(cleanup); }
        throw failure;
      }
    }
    return generated;
  }

  private byte[] devicePolicyAad() {
    byte[] tag = "device-unlocked-card-key-provenance-v1".getBytes(StandardCharsets.UTF_8);
    byte[] combined = Arrays.copyOf(aad, aad.length + tag.length);
    System.arraycopy(tag, 0, combined, aad.length, tag.length);
    return combined;
  }

  private byte[] devicePolicyValue(boolean platformDeviceLock) {
    return ((platformDeviceLock ? "device-unlocked-v1:" : "host-device-unlocked-v2:") + alias).getBytes(StandardCharsets.UTF_8);
  }

  private void verifyDeviceKeyProvenance(SecretKey key) throws Exception {
    File base = devicePolicyFile.getBaseFile(), backup = new File(base.getPath() + ".bak");
    if (!base.exists() && !backup.exists()) throw new IOException("Device-unlocked card key provenance is missing");
    for (File candidate : new File[]{base, backup})
      if (java.nio.file.Files.isSymbolicLink(candidate.toPath()) || (candidate.exists() && (!candidate.isFile() || candidate.length() > 4096)))
        throw new IOException("Invalid device-unlocked card key provenance");
    byte[] value = PasswordVaultFrame.open(key, devicePolicyAad(), devicePolicyFile.readFully());
    try {
      if (!Arrays.equals(value, devicePolicyValue(false)) && !Arrays.equals(value, devicePolicyValue(true)))
        throw new IOException("Invalid device-unlocked card key provenance");
    } finally { Arrays.fill(value, (byte) 0); }
  }

  public boolean exists() {
    File base = file.getBaseFile();
    return base.exists() || new File(base.getPath() + ".bak").exists();
  }

  public synchronized boolean unrecoverable() throws Exception {
    checkDevice();
    if (!exists()) return false;
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
    keys.load(null);
    if (!keys.containsAlias(alias)) return true;
    SecretKey key = (SecretKey) keys.getKey(alias, null);
    if (key == null) return true;
    try { Cipher.getInstance("AES/GCM/NoPadding").init(Cipher.ENCRYPT_MODE, key); return false; }
    catch (android.security.keystore.KeyPermanentlyInvalidatedException invalidated) { return true; }
    catch (android.security.keystore.UserNotAuthenticatedException locked) { return false; }
  }

  public synchronized void resetUnrecoverable() throws Exception {
    if (!unrecoverable()) throw new IOException("Saved passwords are not damaged");
    KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
    keys.load(null);
    if (keys.containsAlias(alias)) keys.deleteEntry(alias);
    if (devicePolicyFile != null) deleteAtomic(devicePolicyFile);
    deleteAtomic(file);
    version.incrementAndGet();
  }

  public synchronized void destroy() throws Exception {
    synchronized (PaymentCardVaultStore.class) {
      KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
      keys.load(null);
      if (keys.containsAlias(alias)) keys.deleteEntry(alias);
      if (keys.containsAlias(alias)) throw new IOException("Card encryption key was not deleted");
    }
    deleteAtomic(file);
    if (devicePolicyFile != null) deleteAtomic(devicePolicyFile);
    version.incrementAndGet();
  }

  private static void deleteAtomic(AtomicFile target) throws IOException {
    target.delete();
    String base = target.getBaseFile().getPath();
    for (File left : new File[]{new File(base), new File(base + ".bak"), new File(base + ".new")})
      if (left.exists() && !left.delete()) throw new IOException("Card storage was not deleted");
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  private JSONArray load() throws Exception {
    JSONArray records = read();
    if (!keepSecurityCode && PaymentCardRecords.dropSecurityCodes(records)) {
      try { persist(records); }
      catch (Exception retriedOnNextRead) { checkDevice(); }
    }
    return records;
  }

  private JSONArray read() throws Exception {
    checkDevice();
    if (!exists()) return new JSONArray();
    File base = file.getBaseFile(), backup = new File(base.getPath() + ".bak");
    for (File candidate : new File[]{base, backup})
      if (java.nio.file.Files.isSymbolicLink(candidate.toPath())
          || (candidate.exists() && (!candidate.isFile() || candidate.length() > PasswordVaultFrame.MAX_FRAME_BYTES)))
        throw new IOException("Invalid card storage");
    byte[] bytes = file.readFully();
    if (bytes.length < PasswordVaultFrame.MIN_FRAME_BYTES || bytes[0] != PasswordVaultFrame.VERSION)
      throw new IOException("Invalid card storage");
    byte[] plaintext = PasswordVaultFrame.open(key(true), aad, bytes);
    try {
      JSONArray records = new JSONArray(new String(plaintext, StandardCharsets.UTF_8));
      checkDevice();
      return records;
    } finally { Arrays.fill(plaintext, (byte) 0); }
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  private void persist(JSONArray records) throws Exception {
    checkDevice();
    if (!keepSecurityCode) PaymentCardRecords.dropSecurityCodes(records);
    byte[] plaintext = records.toString().getBytes(StandardCharsets.UTF_8);
    byte[] frame;
    try { frame = PasswordVaultFrame.seal(key(file.getBaseFile().exists()), aad, plaintext); }
    finally { Arrays.fill(plaintext, (byte) 0); }
    FileOutputStream out = null;
    try { out = file.startWrite(); out.write(frame); file.finishWrite(out); }
    catch (Exception failure) { if (out != null) file.failWrite(out); throw failure; }
    File target = file.getBaseFile();
    target.setReadable(false, false); target.setReadable(true, true);
    target.setWritable(false, false); target.setWritable(true, true);
    version.incrementAndGet();
  }

  public synchronized int migrateToDeviceUnlocked(PaymentCardVaultStore target) throws Exception {
    if (!authenticationRequired || target == null || target.policy == null || !target.policy.requiresDeviceUnlockOnly()
        || alias.equals(target.alias) || file.getBaseFile().getCanonicalFile().equals(target.file.getBaseFile().getCanonicalFile()))
      throw new IOException("Use a separate device-unlocked card vault");
    if (!exists()) return 0;
    JSONArray snapshot = read();
    if (!keepSecurityCode && PaymentCardRecords.dropSecurityCodes(snapshot)) persist(snapshot);
    synchronized (target) {
      target.checkDevice();
      if (target.exists()) {
        if (!snapshot.toString().equals(target.load().toString()))
          throw new IOException("Card migration target already contains different records");
      } else {
        target.persist(snapshot);
        if (!snapshot.toString().equals(target.load().toString()))
          throw new IOException("Card migration verification failed");
      }
      target.checkDevice();
      return snapshot.length();
    }
  }

  // ---- Pure JVM validation, Luhn, brand, and metadata projection (delegated to PaymentCardRecords) ----

  public static String normalizeAndValidatePan(String input) throws IOException {
    return PaymentCardRecords.normalizeAndValidatePan(input);
  }

  public static boolean isValidLuhn(String digits) {
    return PaymentCardRecords.isValidLuhn(digits);
  }

  public static String detectBrand(String digits) {
    return PaymentCardRecords.detectBrand(digits);
  }

  public static int normalizeExpiryYear(int year) throws IOException {
    return PaymentCardRecords.normalizeExpiryYear(year);
  }

  public static int validateExpiryMonth(int month) throws IOException {
    return PaymentCardRecords.validateExpiryMonth(month);
  }

  public static JSONObject summaryOf(JSONObject record) throws JSONException {
    return PaymentCardRecords.summaryOf(record);
  }

  public static List<String> bindings(JSONObject record) throws JSONException {
    return PaymentCardRecords.bindings(record);
  }

  public static String putCardRecord(JSONArray records, String id, CardInput input, long now) throws Exception {
    return PaymentCardRecords.putCardRecord(records, id, input == null ? null : input.delegate, now);
  }

  // ---- Persistent store operations ----

  /** Metadata-only summaries for UI listing. Never includes PAN, CVV, PIN, notes, or recovery codes. */
  public synchronized JSONArray entries() throws Exception {
    JSONArray records = load(), summaries = new JSONArray();
    for (int i = 0; i < records.length(); i++) summaries.put(summaryOf(records.getJSONObject(i)));
    checkDevice();
    return summaries;
  }

  // spec/os/android/passwords/vault.md, "An edited card keeps the billing address left in the editor, and an expired card is kept and marked"
  public synchronized JSONObject editable(String id) throws Exception {
    JSONArray records = load();
    checkDevice();
    for (int i = 0; i < records.length(); i++)
      if (records.getJSONObject(i).getString("id").equals(id)) return PaymentCardRecords.editableOf(records.getJSONObject(i));
    return null;
  }

  /** Native-only full snapshot (contains card numbers/CVVs/notes for native autofill & redaction). */
  public synchronized JSONArray exportEntries() throws Exception {
    JSONArray records = load();
    checkDevice();
    return records;
  }

  public synchronized String saveCard(String id, CardInput input) throws Exception {
    JSONArray records = load();
    String saved = putCardRecord(records, id, input, System.currentTimeMillis());
    persist(records);
    return saved;
  }

  public synchronized JSONObject commitCard(String id, long expectedRevision, CardInput input) throws Exception {
    JSONArray records = load();
    if (id != null) {
      boolean current = false;
      for (int i = 0; i < records.length(); i++) {
        JSONObject item = records.getJSONObject(i);
        if (item.getString("id").equals(id)) current = item.optLong("revision", 0) == expectedRevision;
      }
      if (!current) throw new PasswordVaultStore.RevisionConflict();
    }
    String saved = putCardRecord(records, id, input, System.currentTimeMillis());
    persist(records);
    return new JSONObject().put("id", saved).put("revision", id == null ? 1 : expectedRevision + 1);
  }

  private static int currentRecord(JSONArray records, String id, Long expectedRevision) throws Exception {
    for (int index = 0; index < records.length(); index++) {
      JSONObject record = records.getJSONObject(index);
      if (!record.getString("id").equals(id)) continue;
      if (expectedRevision == null || record.optLong("revision", 0) == expectedRevision) return index;
      break;
    }
    if (expectedRevision != null) throw new PasswordVaultStore.RevisionConflict();
    throw new IOException("Card no longer exists");
  }

  public interface RecordOperation<T> { T run(JSONObject record) throws Exception; }

  public synchronized <T> T useRecord(String id, Long expectedRevision, RecordOperation<T> operation) throws Exception {
    JSONArray records = load();
    int index = currentRecord(records, id, expectedRevision);
    checkDevice();
    return operation.run(records.getJSONObject(index));
  }

  public synchronized void removeExisting(String id, Long expectedRevision) throws Exception {
    JSONArray records = load();
    int index = currentRecord(records, id, expectedRevision);
    checkDevice();
    records.remove(index);
    persist(records);
  }

  public synchronized JSONObject get(String id) throws Exception {
    return useRecord(id, null, record -> record);
  }
}
