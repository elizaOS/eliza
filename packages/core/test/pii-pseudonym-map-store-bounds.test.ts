import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedCachePseudonymMapStore,
  PII_PSEUDONYM_MAP_CACHE_KEY,
  PseudonymMapStoreError,
  loadPseudonymMap,
  pseudonymMapKey,
  savePseudonymMap,
} from "../src/security/pii-pseudonym-map-store.vibe";
import type { PseudonymMapSnapshot } from "../src/security/pii-pseudonym-map.vibe";
import type { ScrubMarkerCache } from "../src/security/pii-scrub-markers.vibe";
import {
  installedSecretCipher,
  registerSecretCipher,
  type SecretCipher,
} from "../src/utils/crypto-primitives.vibe";

const VALID_SALT = "test-pseudonym-map-store-secret-salt-01";
const DEFAULT_CIPHER = installedSecretCipher();

const VALID_SNAPSHOT: PseudonymMapSnapshot = {
  version: 1,
  salt: "snapshot-mint-salt",
  clusters: [
    {
      clusterId: "cluster-1",
      kind: "person",
      pseudonym: "Alice-01",
      aliases: ["Alice Smith"],
      identities: [{ platform: "email", handle: "alice@example.com" }],
      evidence: ["ev-1"],
      firstSeen: 1700000000000,
      rulesetVersion: "v1",
      supersededPseudonyms: [],
    },
  ],
};

function makeCache(initial?: Map<string, unknown>): {
  cache: ScrubMarkerCache;
  backing: Map<string, unknown>;
} {
  const backing = initial ?? new Map<string, unknown>();
  const cache: ScrubMarkerCache = {
    getCache: async <T,>(key: string) => backing.get(key) as T | undefined,
    setCache: async <T,>(key: string, value: T) => {
      backing.set(key, value);
      return true;
    },
  };
  return { cache, backing };
}

afterEach(() => {
  registerSecretCipher(DEFAULT_CIPHER);
});

describe("pii-pseudonym-map-store fail-closed bounds", () => {
  it("rejects non-canonical hex envelopes containing junk characters, whitespace, or odd nibbles", async () => {
    const { cache, backing } = makeCache();
    const store = new EncryptedCachePseudonymMapStore(cache, {
      encryptionSalt: VALID_SALT,
    });
    await store.save(VALID_SNAPSHOT);
    const canonical = backing.get(PII_PSEUDONYM_MAP_CACHE_KEY);
    expect(typeof canonical).toBe("string");
    const [prefix, ivHex, ctHex, tagHex] = (canonical as string).split(":");
    expect(prefix).toBe("v2");

    // Baseline: canonical blob still round-trips cleanly.
    expect(await store.load()).toEqual(VALID_SNAPSHOT);

    // 1) Embedded non-hex junk in IV / ciphertext / tag previously stripped by BufferUtils.fromHex
    backing.set(
      PII_PSEUDONYM_MAP_CACHE_KEY,
      `v2:${ivHex.slice(0, 4)}!!${ivHex.slice(4)}:${ctHex} :${tagHex}\n`,
    );
    await expect(store.load()).rejects.toThrow(PseudonymMapStoreError);

    // 2) Trailing odd hex nibble silently dropped by BufferUtils.fromHex
    backing.set(
      PII_PSEUDONYM_MAP_CACHE_KEY,
      `v2:${ivHex}f:${ctHex}a:${tagHex}0`,
    );
    await expect(store.load()).rejects.toThrow(PseudonymMapStoreError);

    // 3) Empty ciphertext or IV or tag segment
    backing.set(PII_PSEUDONYM_MAP_CACHE_KEY, `v2:${ivHex}::${tagHex}`);
    await expect(store.load()).rejects.toThrow(PseudonymMapStoreError);

    // 4) Even-length valid hex truncated tag still surfaces the AES-GCM tag length error
    backing.set(
      PII_PSEUDONYM_MAP_CACHE_KEY,
      `v2:${ivHex}:${ctHex}:${tagHex.slice(0, 8)}`,
    );
    await expect(store.load()).rejects.toThrow(
      /Invalid AES-GCM tag length: 4 bytes\. Expected 16 bytes\./,
    );
  });

  it("rejects invalid UTF-8 bytes in decrypted payload instead of silently replacing with U+FFFD", async () => {
    const { cache, backing } = makeCache();
    const store = new EncryptedCachePseudonymMapStore(cache, {
      encryptionSalt: VALID_SALT,
    });
    await store.save(VALID_SNAPSHOT);

    const rawBytes = new TextEncoder().encode(JSON.stringify(VALID_SNAPSHOT));
    // Replace 'A' of "Alice-01" with an invalid lone UTF-8 continuation byte 0xff
    const targetIdx = rawBytes.indexOf("A".charCodeAt(0));
    expect(targetIdx).toBeGreaterThan(0);
    const corruptedUtf8 = new Uint8Array(rawBytes);
    corruptedUtf8[targetIdx] = 0xff;

    const native = installedSecretCipher();
    registerSecretCipher({
      encryptAes256Gcm: native.encryptAes256Gcm,
      decryptAes256Cbc: native.decryptAes256Cbc,
      decryptAes256Gcm: () => corruptedUtf8,
    });

    await expect(store.load()).rejects.toThrow(PseudonymMapStoreError);
    expect(backing.has(PII_PSEUDONYM_MAP_CACHE_KEY)).toBe(true);
  });

  it("fails closed on malformed cipher output (short tag / empty ciphertext) without overwriting cache", async () => {
    const { cache, backing } = makeCache();
    const store = new EncryptedCachePseudonymMapStore(cache, {
      encryptionSalt: VALID_SALT,
    });
    await store.save(VALID_SNAPSHOT);
    const originalBlob = backing.get(PII_PSEUDONYM_MAP_CACHE_KEY);

    const native = installedSecretCipher();

    // Case A: cipher returns truncated 4-byte tag
    const shortTagCipher: SecretCipher = {
      decryptAes256Gcm: native.decryptAes256Gcm,
      decryptAes256Cbc: native.decryptAes256Cbc,
      encryptAes256Gcm: (key, iv, pt, aad) => {
        const res = native.encryptAes256Gcm(key, iv, pt, aad);
        return { ciphertext: res.ciphertext, tag: res.tag.slice(0, 4) };
      },
    };
    registerSecretCipher(shortTagCipher);
    await expect(store.save(VALID_SNAPSHOT)).rejects.toThrow(
      PseudonymMapStoreError,
    );
    expect(backing.get(PII_PSEUDONYM_MAP_CACHE_KEY)).toBe(originalBlob);

    // Case B: cipher returns empty ciphertext
    registerSecretCipher({
      decryptAes256Gcm: native.decryptAes256Gcm,
      decryptAes256Cbc: native.decryptAes256Cbc,
      encryptAes256Gcm: () => ({
        ciphertext: new Uint8Array(0),
        tag: new Uint8Array(16),
      }),
    });
    await expect(store.save(VALID_SNAPSHOT)).rejects.toThrow(
      PseudonymMapStoreError,
    );
    expect(backing.get(PII_PSEUDONYM_MAP_CACHE_KEY)).toBe(originalBlob);

    // Case C: cipher throws during encryption -> wrapped as PseudonymMapStoreError (not raw Foreign)
    registerSecretCipher({
      decryptAes256Gcm: native.decryptAes256Gcm,
      decryptAes256Cbc: native.decryptAes256Cbc,
      encryptAes256Gcm: () => {
        throw new Error("boom-encrypt");
      },
    });
    const key = Effect.runSync(
      pseudonymMapKey({ encryptionSalt: VALID_SALT }),
    );
    const err = await Effect.runPromise(
      Effect.flip(savePseudonymMap(cache, key, VALID_SNAPSHOT)),
    );
    expect(err).toBeInstanceOf(PseudonymMapStoreError);
    expect(backing.get(PII_PSEUDONYM_MAP_CACHE_KEY)).toBe(originalBlob);
  });

  it("isolates module AAD and IV buffers from mutating cipher implementations", async () => {
    const { cache } = makeCache();
    const native = installedSecretCipher();
    registerSecretCipher({
      decryptAes256Cbc: native.decryptAes256Cbc,
      encryptAes256Gcm: (key, iv, pt, aad) => {
        const res = native.encryptAes256Gcm(key, iv, pt, aad);
        // Mutate caller-supplied AAD and IV in place after encryption
        aad.fill(0);
        iv.fill(0);
        return res;
      },
      decryptAes256Gcm: (key, iv, ct, tag, aad) => {
        const out = native.decryptAes256Gcm(key, iv, ct, tag, aad);
        aad.fill(0xff);
        return out;
      },
    });

    const store = new EncryptedCachePseudonymMapStore(cache, {
      encryptionSalt: VALID_SALT,
    });
    await store.save(VALID_SNAPSHOT);

    // Restore clean native cipher: persisted blob must decrypt with the real AAD and original IV
    registerSecretCipher(DEFAULT_CIPHER);
    expect(await store.load()).toEqual(VALID_SNAPSHOT);
  });

  it("requires strict boolean true acknowledgement from cache.setCache and rejects invalid keys, salts, and caches", async () => {
    // 1) Non-boolean truthy setCache return must fail closed
    const badAckCache: ScrubMarkerCache = {
      getCache: async () => undefined,
      setCache: (async () => "not-a-boolean") as unknown as ScrubMarkerCache["setCache"],
    };
    const badAckStore = new EncryptedCachePseudonymMapStore(badAckCache, {
      encryptionSalt: VALID_SALT,
    });
    await expect(badAckStore.save(VALID_SNAPSHOT)).rejects.toThrow(
      PseudonymMapStoreError,
    );

    // 2) Whitespace-only or non-string encryptionSalt and null options must fail closed with PseudonymMapStoreError
    expect(() =>
      new EncryptedCachePseudonymMapStore(makeCache().cache, {
        encryptionSalt: "   \t\n ",
      }),
    ).toThrow(PseudonymMapStoreError);
    expect(() =>
      new EncryptedCachePseudonymMapStore(makeCache().cache, {
        encryptionSalt: 12345 as unknown as string,
      }),
    ).toThrow(PseudonymMapStoreError);
    expect(() =>
      new EncryptedCachePseudonymMapStore(
        makeCache().cache,
        null as unknown as { encryptionSalt?: string },
      ),
    ).toThrow(PseudonymMapStoreError);

    // 3) Invalid cache object rejected immediately in constructor and direct effect entrypoints
    expect(() =>
      new EncryptedCachePseudonymMapStore(null as unknown as ScrubMarkerCache, {
        encryptionSalt: VALID_SALT,
      }),
    ).toThrow(PseudonymMapStoreError);
    const key = Effect.runSync(
      pseudonymMapKey({ encryptionSalt: VALID_SALT }),
    );
    const loadBadCacheErr = await Effect.runPromise(
      Effect.flip(
        loadPseudonymMap({} as unknown as ScrubMarkerCache, key),
      ),
    );
    expect(loadBadCacheErr).toBeInstanceOf(PseudonymMapStoreError);

    // 4) Wrong-length or non-Uint8Array key fails closed with PseudonymMapStoreError on load & save
    const { cache } = makeCache();
    const loadBadKeyErr = await Effect.runPromise(
      Effect.flip(loadPseudonymMap(cache, new Uint8Array(16))),
    );
    expect(loadBadKeyErr).toBeInstanceOf(PseudonymMapStoreError);
    const saveBadKeyErr = await Effect.runPromise(
      Effect.flip(savePseudonymMap(cache, new Uint8Array(16), VALID_SNAPSHOT)),
    );
    expect(saveBadKeyErr).toBeInstanceOf(PseudonymMapStoreError);
  });
});
