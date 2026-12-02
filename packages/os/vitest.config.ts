import { fileURLToPath } from "node:url";
import { project } from "vibestack/testing/vitest";

export default project({
  root: import.meta.dirname,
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
