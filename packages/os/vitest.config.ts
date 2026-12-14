import { fileURLToPath } from "node:url";
import { project } from "vibestack/testing/vitest";

export default project({
  root: import.meta.dirname,
  tests: [
    "test/**/*.test.{ts,tsx,vibe}",
    "generated/stories/stories.test.tsx",
    "android/calendar/test/native-host/*.test.mjs",
    "native/ota-trust/scripts/*.test.mjs",
  ],
  plugins: [{
    name: "os-protection-model-source",
    config: () => ({
      resolve: {
        alias: {
          "#protection-model": fileURLToPath(new URL("./gen/os__browser__protection.ts", import.meta.url)),
        },
      },
    }),
  }],
});
