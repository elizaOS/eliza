// Knip reads .vibe files through VibeLang's own compiler, which gives it a module's imports and exports without bodies.
// Each exception below names something Knip cannot follow:
//   ignore vibestack/examples/**            standalone projects with their own install, outside the workspace
//   ignore **/test/fixtures/**              inputs the tools' tests read as text, never imported
//   ignoreIssues server.vibe exports        AGENTS is used in its own file, in a body ignoreExportsUsedInFile cannot see
//   ignoreIssues sse.ts, relay-frames.ts exports  verified //@ modules whose laws and helpers the proof stage reads, not another module
//   ignoreIssues assistant host.vibe exports  RecordUnreadable is thrown only in its own file, yet the declarations of the exported reads must name it
//   ignoreIssues clock import.vibe exports  ClockImportUnreadable is thrown only in its own file, yet the declarations of the keeper's exported reads must name it
//   root lemmascript                       run as an executable by vibestack/prove.ts
//   root @vitest/browser                    loaded by Vitest's browser mode, beside @vitest/browser-playwright
//   root @repo/design-system                read as files by vibestack/design/test/design.test.ts
//   tailwindcss (ui, design-system, studio, cloud, console)  resolved by @tailwindcss/vite and the lint plugin from CSS
//   console @elizaos/plugin-inbox           named in apps/console/launch.json and imported by the agent the console runs
//   entry console src/dev/runner.vibe       forked by path by the console's agent environment, never imported
//   core @biomejs/biome                     resolved by path in src/catalog/generate.vibe
//   entry *.meta.tsx, *.css (ui, cloud)     read by the design tool and the page's index.html
//   entry *.schema, *.contract              imported by the tests vibestack/testing/generate.ts writes under .cache/
//   design-system eslint, eslint-plugin-better-tailwindcss, typescript-eslint  loaded by name in vibestack/design/test/design.test.ts
//   plugin root duplicate exports          named and default entry points for the same factory
//   network @mockoon/cli                   spawned in the VibeLang relay test
//   entry vibestack/remote/box.ts          run over ssh and spawned by path by the remote client and tests, never imported
//   entry vibestack/machine.ts             read as text by vibestack/units.ts, which copies it into each gen/ as _machine.ts
//   entry vibestack/{lsc,conform}-worker.ts  spawned by path as worker processes by action.ts and conform.ts, never imported
//   entry safari extension/*.js             loaded by Safari from the extension's manifest.json and popup.html, never imported
import vibelang from "vibelang/knip"

export default {
  compilers: { vibe: vibelang, vibex: vibelang },
  "ignore": [
    "vibestack/examples/**",
    "**/test/fixtures/**",
    "**/test/fixture/**"
  ],
  "ignoreExportsUsedInFile": true,
  "ignoreIssues": {
    "vibestack/studio/src/server.vibe": ["exports"],
    "packages/cloud/src/services/sse.ts": ["exports"],
    "packages/cloud/src/client/relay-frames.ts": ["exports"],
    "packages/plugin-assistant/src/host.vibe": ["exports"],
    "packages/plugin-clock/src/import.vibe": ["exports"],
    "packages/plugin-agent-orchestrator/src/index.vibe": ["duplicates"],
    "packages/plugin-anthropic/src/index.vibe": ["duplicates"],
    "packages/plugin-coding-tools/src/index.vibe": ["duplicates"],
    "packages/plugin-computeruse/src/index.vibe": ["duplicates"],
    "packages/plugin-discord/src/index.vibe": ["duplicates"],
    "packages/plugin-elizacloud/src/index.vibe": ["duplicates"],
    "packages/plugin-embeddings/src/index.vibe": ["duplicates"],
    "packages/plugin-github/src/index.vibe": ["duplicates"],
    "packages/plugin-imessage/src/index.vibe": ["duplicates"],
    "packages/plugin-openai/src/index.vibe": ["duplicates"],
    "packages/plugin-pdf/src/index.vibe": ["duplicates"],
    "packages/plugin-pty/src/index.vibe": ["duplicates"],
    "packages/plugin-signal/src/index.vibe": ["duplicates"],
    "packages/plugin-slack/src/index.vibe": ["duplicates"],
    "packages/plugin-telegram/src/index.vibe": ["duplicates"],
    "packages/plugin-video/src/index.vibe": ["duplicates"],
    "packages/plugin-vision/src/index.vibe": ["duplicates"],
    "packages/plugin-web-search/src/index.vibe": ["duplicates"],
    "packages/plugin-x/src/index.vibe": ["duplicates"],
    "packages/plugin-assistant/src/index.vibe": ["duplicates"],
    "packages/plugin-browser/src/index.vibe": ["duplicates"],
    "packages/plugin-calendar/src/index.vibe": ["duplicates"],
    "packages/plugin-drive/src/index.vibe": ["duplicates"],
    "packages/plugin-files/src/index.vibe": ["duplicates"],
    "packages/plugin-inbox/src/index.vibe": ["duplicates"],
    "packages/plugin-maps/src/index.vibe": ["duplicates"],
    "packages/plugin-workflows/src/index.vibe": ["duplicates"],
    "packages/plugin-form/src/index.vibe": ["duplicates"],
    "packages/plugin-goals/src/index.vibe": ["duplicates"],
    "packages/plugin-google-workspace/src/index.vibe": ["duplicates"],
    "packages/plugin-health/src/index.vibe": ["duplicates"],
    "packages/plugin-knowledge/src/index.vibe": ["duplicates"],
    "packages/plugin-blocker/src/index.vibe": ["duplicates"],
    "packages/plugin-meetings/src/index.vibe": ["duplicates"],
    "packages/plugin-sqlite/src/index.vibe": ["duplicates"],
    "packages/plugin-sql/src/index.vibe": ["duplicates"],
    "packages/plugin-trajectory-logger/src/index.vibe": ["duplicates"],
    "packages/plugin-relationships/src/index.vibe": ["duplicates"],
    "packages/plugin-scheduling/src/index.vibe": ["duplicates"],
    "packages/plugin-todos/src/index.vibe": ["duplicates"]
  },
  "workspaces": {
    ".": {
      "ignoreBinaries": ["boat", "forge", "ruff", "rustc", "semgrep", "systemd-run", "xz"],
      "entry": [
        "alchemy.run.ts",
        "vibestack/design/cli.ts",
        "vibestack/stories/cli.ts",
        "vibestack/remote-cache.ts",
        "vibestack/remote/box.ts",
        "vibestack/chromium.ts",
        "vibestack/machine.ts",
        "vibestack/memory-preload.ts",
        "vibestack/lsc-worker.ts",
        "vibestack/conform-worker.ts",
        "vibestack/*/test/*.test.ts",
        "vibestack/testing/test/fixture/*/src/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "vibestack/**/*.{ts,tsx,vibe,vibex}",
        "!vibestack/studio/**"
      ],
      "ignoreDependencies": [
        "@alchemy.run/cloudflare",
        "@alchemy.run/test",
        "lemmascript",
        "@vitest/browser",
        "@repo/design-system"
      ]
    },
    "apps/console": {
      "entry": [
        "src/serve.vibe",
        "src/dev/runner.vibe",
        "test/**/*.test.ts"
      ],
      "project": [
        "src/**/*.{ts,tsx,vibe,css}",
        "test/**/*.ts"
      ],
      "ignoreDependencies": [
        "@elizaos/plugin-inbox",
        "tailwindcss"
      ]
    },
    "packages/ui": {
      "entry": [
        "src/**/*.{meta,stories}.tsx"
      ],
      "project": [
        "**/*.{ts,tsx,vibe,vibex,css}"
      ],
      "ignoreDependencies": [
        "tailwindcss"
      ]
    },
    "packages/design-system": {
      "ignoreDependencies": [
        "eslint",
        "eslint-plugin-better-tailwindcss",
        "tailwindcss",
        "typescript-eslint"
      ]
    },
    "vibestack/studio": {
      "entry": [
        "src/main.vibe",
        "src/project.ts",
        "src/doc.ts"
      ],
      "project": [
        "src/**/*.{ts,tsx,vibe,vibex,css}",
        "test/**/*.{ts,tsx,vibe,vibex}"
      ],
      "ignoreDependencies": [
        "tailwindcss"
      ]
    },
    "packages/core": {
      "entry": [
        "test/**/*.test.{ts,vibe}",
        "test/drivers/*.ts",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ]
    },
    "packages/core-node": {
      "entry": [
        "test/**/*.test.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ],
      "ignoreDependencies": [
        "@biomejs/biome",
        "@effect/platform-node-shared"
      ]
    },
    "packages/cloud": {
      "entry": [
        "test/**/*.test.{ts,vibe}",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,tsx,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ]
    },
    "packages/cloud-worker": {
      "ignoreBinaries": ["redis-server"],
      "entry": [
        "alchemy.run.ts",
        "deploy/**/*.ts",
        "src/{index,main}.vibe",
        "src/pages/render.tsx",
        "src/pages/*.{meta.tsx,css}",
        "test/**/*.test.{ts,vibe}",
        "test/drivers/*.ts"
      ],
      "project": [
        "deploy/**/*.ts",
        "src/**/*.{ts,tsx,vibe,vibex,css}",
        "test/**/*.{ts,vibe,vibex}"
      ],
      "ignoreDependencies": [
        "@effect/platform-node-shared",
        "tailwindcss"
      ]
    },
    "packages/agent": {
      "vitest": { "config": [] },
      "entry": [
        "vitest.config.ts",
        "test/**/*.test.{ts,vibe}",
        "test/drivers/*.ts",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ]
    },
    "packages/agent-host": {
      "vitest": { "config": [] },
      "entry": [
        "vitest.config.ts",
        "src/{index,bin}.vibe",
        "test/**/*.test.{ts,vibe}",
        "test/drivers/*.ts",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ],
      "ignoreDependencies": [
        "@effect/platform-node-shared"
      ]
    },
    "packages/agent-host/test/support/product-plugin": {
      "entry": ["entry.ts"]
    },
    "packages/agent-host/test/support/hosted-fixture": {},
    "packages/plugin-assistant": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-browser-client": {
      "entry": ["gen/browser__screen{,__address,__library,__reading,__share}.react.ts", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-calendar-client": {
      "entry": ["gen/calendar__screen{,__editor,__deletions,__agent,__link,__sharing,__reminderReopen}.react.ts", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-drive-client": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-inbox-client": {
      "entry": ["gen/inbox__screen{,__message,__drafts,__adding,__suggestion,__sending,__marking}.react.ts", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-workflow-client": {
      "entry": ["gen/workflow__screen{,__list,__runs,__approvals,__sheet,__builder,__generate,__automations,__clock}.react.ts", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-telegram-client": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-signal-client": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-maps-client": {
      "entry": ["gen/maps__screen{,__credits}.react.ts", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-network": {
      "ignoreDependencies": ["@mockoon/cli"]
    },
    "packages/plugin-native-photo-graph": {
      "ignoreDependencies": ["@elizaos/os"]
    },
    "packages/plugin-native-safari-extension": {
      "entry": ["extension/{background,content,popup}.js"],
      "ignoreDependencies": ["@elizaos/os"]
    },
    "packages/plugin-notes-client": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-wallet-client": {
      "entry": ["src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/plugin-workflows": {
      "entry": ["src/worker/main.vibe", "src/**/*.{schema,contract}.{ts,vibe}"]
    },
    "packages/os": {
      "entry": [
        "src/{index,cli}.vibe",
        "test/**/*.test.{ts,vibe}",
        "test/drivers/*.ts",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ],
      "ignoreDependencies": [
        "@effect/platform-node-shared"
      ],
      "ignoreUnresolved": [
        "./runtime-config.mjs"
      ]
    },
    "packages/os-bridges": {
      "entry": [
        "gen/os__launcherUpdate{,__page}.react.ts",
        "test/**/*.test.{ts,vibe}",
        "src/**/*.{schema,contract}.{ts,vibe}"
      ],
      "project": [
        "src/**/*.{ts,vibe,vibex}",
        "test/**/*.{ts,vibe,vibex}"
      ]
    }
  }
}
