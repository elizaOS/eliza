import { expect, it } from "vitest";
import { provisioningComponents } from "../aosp/launcher-provisioning.mjs";

const activity = (name: string, action: string, categories: string[], data = "") => [
  `    E: activity (line=1)`,
  `      A: android:name(0x01010003)="${name}" (Raw: "${name}")`,
  `      A: android:exported(0x01010010)=(type 0x12)0xffffffff`,
  `        E: intent-filter (line=2)`,
  `          E: action (line=3)`,
  `            A: android:name(0x01010003)="${action}" (Raw: "${action}")`,
  ...categories.flatMap((category) => [
    `          E: category (line=4)`,
    `            A: android:name(0x01010003)="${category}" (Raw: "${category}")`,
  ]),
  ...(data
    ? [
        `          E: data (line=5)`,
        `            A: android:scheme(0x01010027)="${data}" (Raw: "${data}")`,
      ]
    : []),
];

const manifest = (homeData = "") =>
  [
    ...activity(
      "com.example.MainActivity",
      "android.intent.action.MAIN",
      ["android.intent.category.HOME", "android.intent.category.DEFAULT"],
      homeData,
    ),
    ...activity("com.example.AssistActivity", "android.intent.action.ASSIST", [
      "android.intent.category.DEFAULT",
    ]),
  ].join("\n");

it("does not provision from an intent filter that requires data", () => {
  expect(provisioningComponents(manifest(), "com.example")).toEqual({
    home: "com.example.MainActivity",
    assistant: "com.example.AssistActivity",
    autofill: null,
  });
  expect(() => provisioningComponents(manifest("https"), "com.example")).toThrow(
    "The APK must declare exactly one MAIN/HOME/DEFAULT activity; found 0",
  );
});
