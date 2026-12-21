import { assert, describe, it } from "@effect/vitest";
import {
  installedSecretCipher,
  nodeSecretCipher,
  registerSecretCipher,
  SecretCipherUnavailableError,
  type SecretCipher,
} from "../src/utils/crypto-primitives.vibe";

describe("crypto-primitives hardening", () => {
  it("registerSecretCipher fails closed on null/partial ciphers so installedSecretCipher throws SecretCipherUnavailableError", () => {
    const original = installedSecretCipher();
    try {
      registerSecretCipher(null as unknown as SecretCipher);
      assert.throws(() => installedSecretCipher(), SecretCipherUnavailableError);

      registerSecretCipher({
        encryptAes256Gcm: () => ({ ciphertext: new Uint8Array(), tag: new Uint8Array() }),
      } as unknown as SecretCipher);
      assert.throws(() => installedSecretCipher(), SecretCipherUnavailableError);
    } finally {
      registerSecretCipher(original);
    }
    assert.strictEqual(installedSecretCipher(), original);
  });

  it("rejects non-Uint8Array key/iv/plaintext/aad/ciphertext inputs that spoof .length", () => {
    const cipher = installedSecretCipher();
    const key = new Uint8Array(32);
    const iv = new Uint8Array(12);
    const aad = new Uint8Array(0);
    const plaintext = new Uint8Array([1, 2, 3]);
    const tag = new Uint8Array(16);

    assert.throws(() => cipher.encryptAes256Gcm("k".repeat(32) as unknown as Uint8Array, iv, plaintext, aad), TypeError);
    assert.throws(() => cipher.encryptAes256Gcm(key, iv, null as unknown as Uint8Array, aad), TypeError);
    assert.throws(() => cipher.encryptAes256Gcm(key, iv, plaintext, "aad" as unknown as Uint8Array), TypeError);
    assert.throws(() => cipher.decryptAes256Gcm(key, iv, "ct" as unknown as Uint8Array, tag, aad), TypeError);
    assert.throws(() => cipher.decryptAes256Gcm(key, iv, plaintext, "t".repeat(16) as unknown as Uint8Array, aad), TypeError);
  });

  it("decryptAes256Cbc rejects empty or non-block-aligned ciphertext before invoking node crypto", () => {
    let createCalls = 0;
    const fakeCipher = nodeSecretCipher({
      createCipheriv() {
        throw new Error("unexpected");
      },
      createDecipheriv() {
        createCalls++;
        return {
          setAAD() {},
          setAuthTag() {},
          update: () => new Uint8Array(0),
          final: () => new Uint8Array(0),
        };
      },
    });
    assert.ok(fakeCipher);
    assert.throws(() => fakeCipher!.decryptAes256Cbc(new Uint8Array(32), new Uint8Array(16), new Uint8Array(0)), RangeError);
    assert.throws(() => fakeCipher!.decryptAes256Cbc(new Uint8Array(32), new Uint8Array(16), new Uint8Array(17)), RangeError);
    assert.strictEqual(createCalls, 0);
  });

  it("encryptAes256Gcm rejects truncated auth tags and non-Uint8Array chunks, and nodeSecretCipher catches throwing getters", () => {
    const brokenCipher = nodeSecretCipher({
      createCipheriv() {
        return {
          setAAD() {},
          update: (d: Uint8Array) => d,
          final: () => new Uint8Array(0),
          getAuthTag: () => new Uint8Array(8),
        };
      },
      createDecipheriv() {
        throw new Error("unexpected");
      },
    });
    assert.ok(brokenCipher);
    assert.throws(
      () => brokenCipher!.encryptAes256Gcm(new Uint8Array(32), new Uint8Array(12), new Uint8Array([1]), new Uint8Array(0)),
      RangeError,
    );

    const throwingSource = Object.defineProperty({}, "createCipheriv", {
      get() {
        throw new Error("getter fault");
      },
    });
    assert.strictEqual(nodeSecretCipher(throwingSource), undefined);
  });
});
