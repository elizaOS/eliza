// A project's `.storybook/main.ts` is `export default defineMain(import.meta.dirname)`. Storybook and Vite are
// the project's own: this file names them as strings and hands Vite a plain object, so the tool installs neither.
import { dirname, relative, resolve } from "node:path";
import { type InitialObservation, type Options, generator, listener, outOf, stampObserved } from "./emit.ts";

export interface Watcher {
  on(event: string, listener: (file: string) => void): unknown;
  off?(event: string, listener: (file: string) => void): unknown;
  removeListener?(event: string, listener: (file: string) => void): unknown;
}
export interface ServerLike { watcher: Watcher; httpServer?: { once(event: string, listener: () => void): unknown } | null }

/**
 * Storybook's main config for the project whose `.storybook` directory is `dir`: the generated stories and the
 * hand-written ones, regenerated as components change. The project is never the working directory, which
 * belongs to whatever loads the config.
 */
export function defineMain(dir: string, options: Omit<Options, "root"> = {}) {
  const root = dirname(dir);
  const generate = generator({ ...options, root });
  const run = (observe?: (file: string) => void) => {
    for (const line of generate(observe).diagnostics) console.warn(`stories: ${line}`);
  };
  // Storybook lists stories before Vite starts, so they are written now and their observed paths/stamps seed the watcher.
  const initialPaths = new Set<string>();
  run((file) => initialPaths.add(file));
  let initialObserved: InitialObservation | undefined = { paths: initialPaths, stamps: stampObserved(initialPaths) };
  const generated = relative(dir, resolve(root, options.out ?? outOf(root))).replaceAll("\\", "/");
  return {
    framework: "@storybook/react-vite",
    stories: [`${generated || "."}/*.stories.tsx`, "../src/**/*.stories.@(ts|tsx)"],
    addons: ["@storybook/addon-a11y", "@storybook/addon-vitest"],
    core: { disableTelemetry: true },
    viteFinal: <Config extends { plugins?: unknown[] }>(config: Config) => {
      let release: (() => void) | undefined;
      const cleanup = () => {
        release?.();
        release = undefined;
      };
      return {
        ...config,
        plugins: [
          ...(config.plugins ?? []),
          {
            name: "vibestack-stories",
            configureServer(server: ServerLike) {
              cleanup();
              const seeded = initialObserved;
              initialObserved = undefined;
              const changed = listener(root, options.out, run, seeded);
              const events = ["add", "change", "unlink"] as const;
              for (const event of events) server.watcher.on(event, changed.change);
              release = () => {
                const detach = server.watcher.off ?? server.watcher.removeListener;
                if (detach) for (const event of events) detach.call(server.watcher, event, changed.change);
                changed.close();
              };
              server.httpServer?.once("close", cleanup);
            },
            closeWatcher() { cleanup(); },
            closeBundle() { cleanup(); },
          },
        ],
      };
    },
  };
}
