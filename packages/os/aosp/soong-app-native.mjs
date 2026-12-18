import { createHash } from "node:crypto";
import fs from "node:fs";

export function soongText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim();
}

export function soongPath(value) {
  return soongText(value).replace(/\\/g, "/").replace(/^\.\//, "");
}

export function soongDigest(value) {
  return soongText(value).replace(/[:\s-]/g, "").toLowerCase();
}

export function soongManifest(bytes) {
  const manifest = JSON.parse(String(bytes).replace(/^[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu, ""));
  return {
    ...manifest,
    patch: soongPath(manifest.patch),
    patchSha256: soongDigest(manifest.patchSha256),
    baselineLockSha256: soongDigest(manifest.baselineLockSha256),
  };
}

/** Reviewed build/soong extension for installing admitted APK native payloads. */
export function soongAppNativePatch() {
  const directory = new URL(
    "./patches/soong-app-native/",
    import.meta.url,
  );
  const bytes = fs.readFileSync(new URL("manifest.json", directory));
  const manifest = soongManifest(bytes);
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  if (
    hash(fs.readFileSync(new URL(manifest.patch, directory))) !==
    manifest.patchSha256
  )
    throw new Error("Soong native installation patch hash mismatch");
  if (
    hash(
      fs.readFileSync(
        new URL(
          "./sources/pixel10a-stallion.json",
          import.meta.url,
        ),
      ),
    ) !== manifest.baselineLockSha256
  )
    throw new Error("Soong native installation source lock changed");
  return { name: "soong-app-native", manifest, manifestSha256: hash(bytes) };
}
