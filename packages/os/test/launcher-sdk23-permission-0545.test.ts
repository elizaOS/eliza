import { expect, it } from "vitest";
import { validateInspection } from "../aosp/stage-launcher-overlay.ts";

const descriptor = {
  schemaVersion: 1 as const,
  brand: "eliza",
  moduleName: "ElizaLauncher",
  packageName: "com.example.launcher",
  apkSha256: "0".repeat(64),
  certificateSha256: "a".repeat(64),
  defaultPermissions: ["android.permission.POST_NOTIFICATIONS"],
};
const xml = [
  "    E: activity (line=1)",
  '      A: android:name(0x01010003)="com.example.MainActivity" (Raw: "com.example.MainActivity")',
  "      A: android:exported(0x01010010)=(type 0x12)0xffffffff",
  "        E: intent-filter (line=2)",
  "          E: action (line=3)",
  '            A: android:name(0x01010003)="android.intent.action.MAIN" (Raw: "android.intent.action.MAIN")',
  "          E: category (line=4)",
  '            A: android:name(0x01010003)="android.intent.category.HOME" (Raw: "android.intent.category.HOME")',
  "          E: category (line=5)",
  '            A: android:name(0x01010003)="android.intent.category.DEFAULT" (Raw: "android.intent.category.DEFAULT")',
].join("\n");
const signatures = `certificate SHA-256 digest: ${"a".repeat(64)}`;

it("counts a uses-permission-sdk-23 declaration as declared", () => {
  const badging = [
    "package: name='com.example.launcher'",
    "uses-permission-sdk-23: name='android.permission.POST_NOTIFICATIONS'",
  ].join("\n");
  expect(() => validateInspection(descriptor, badging, xml, signatures, false)).not.toThrow();
  const missing = "package: name='com.example.launcher'";
  expect(() => validateInspection(descriptor, missing, xml, signatures, false)).toThrow(
    "Launcher does not declare android.permission.POST_NOTIFICATIONS",
  );
});
