# Eliza on Vibestack

This workspace specifies Eliza v4 on Vibestack: the kernel, the agent host,
the device image, the cloud services and the assistant plugins. Agents run
on the device; the cloud serves identity, billing and model access. The
specification covers requirements, Quint models, and the generated
contracts for the VibeLang and Effect implementation.

Start with [the package specifications](spec/index.md),
[the agent procedure](AGENTS.md) and [the spec reference](SPEC.md).
The source baseline is Eliza commit
`72fed7e4069ecd35d61d886ab6eec5c02c137517`. This line starts from root commit
`721686ceb43ba15c13a6d99069812ab9100df008`, seeded from commit
`71d7b30f404b91d7ec48741ac288d6c8d911f3e2` of the private elizaOS/eliza-vibestack
repository; its toolchain is merged from lalalune/vibestack commit
`45cc5c35d58b8dc18b0a57b116fde2386eef5528`.

The vendored Vibestack toolchain incorporates upstream changes through [VibeStack 0.4.6](https://github.com/SlopDotCash/vibestack/releases/tag/v0.4.6). Eliza retains its [repository lint and verification policies](CONTRIBUTING.md).

## Setup and verification

Use Node 26, pnpm 10.24.0 and Dafny 4.11.

```sh
pnpm install --frozen-lockfile
pnpm gen
pnpm check
pnpm verify
```

`pnpm check` generates the contracts, checks model traces and replay,
proves safety obligations, runs available journeys, and lists changes for
review. `pnpm accept` records the user's review. Each package's shell is
implemented from its accepted specification.

### Browser walkthroughs against shared website twins

Use a trusted checkout of [vibestack-emulators](https://github.com/SlopDotCash/vibestack-emulators). Run `pnpm install --frozen-lockfile` and `pnpm start` there first. In the Eliza checkout, on the same machine as the server, run

```sh
export VIBESTACK_EMULATORS_DIR=/absolute/path/to/vibestack-emulators
pnpm -s --filter @elizaos/os qa:twins gmail gcal --run eliza-demo --json
pnpm --filter @elizaos/os qa:twins --browse
pnpm --filter @elizaos/os test test/walkthrough-engine.test.ts -t 'shared website twins'
```

Pass a returned `sites[].url` and the corresponding `tasks[].prompt` to a browser agent. Omit the site IDs to list the whole catalog. The command imports the QA driver from the trusted checkout. Use `--url` or `VIBESTACK_TWINS_URL` to select another loopback origin. The default is `http://127.0.0.1:4319`.

With `--browse`, the driver prepares a separate synthetic session per site. Eliza's Chromium page reader, planner interface and walkthrough engine handle the search using a deterministic planner. The QA host approves only the exact local search form and checks the visible quote against the isolated API state before resetting the session. The requested run is left untouched. No external account or model key is needed.

To try the same websites in a browser agent, open `http://127.0.0.1:4319/?run=eliza-demo` in a local test browser and choose a site. Use the on-page demo sign-in and second factor. Leave approvals and private-entry prompts with the person. Choose distinct run names for concurrent sessions.

### Android password recovery fixture

The Passwords instrumentation uses Android Keystore and a disposable PGlite
Cloud Worker. Use an unlocked Android 15 or later test emulator with a screen
lock and install the test APK from the portable module:

```sh
ANDROID_SERIAL=emulator-5554 gradle -p packages/os/android/passwords/test/fixture \
  -PcapacitorAndroidDir=/path/to/installed/@capacitor/android \
  :elizaos-capacitor-passwords:installDebugAndroidTest
```

Run the focused journey from the Eliza root after `pnpm gen --owner cloud`:

```sh
PASSWORD_ANDROID_FIXTURE=emulator-5554 pnpm --filter @elizaos/cloud-worker exec \
  vitest run test/password-backup.test.vibe -t 'Android cold start'
```

For a restore into a second Android Keystore, prepare two independently created
emulators using the steps above. Set `PASSWORD_ANDROID_FIXTURE=emulator-5554,emulator-5556`
in the same command. The first device saves the vault and the second enrolls a
fresh device grant and restores into its empty vault. A single serial exercises
both phases in separate processes on that emulator.

Each phase uses a temporary HTTPS reverse mapping on its selected emulator
and removes it when the phase ends. The test process trusts only its disposable cert
for these calls. The fixture browser approves a synthetic account through
the same Worker routes that the production app uses.

[The Vibestack toolchain guide](vibestack/README.md) explains Studio,
commands, examples and generated files. The MIT license is in [LICENSE](LICENSE).

## Contributing

The default branch is `develop`. Open contribution pull requests against `develop`.
Verify through the application's normal entry points that the top-level
stories, rules, and Quint models are fully implemented and integrated.
Every change must follow them exactly. Run the full `pnpm verify` suite
and confirm that all checks pass, including Quint, Dafny, Bombadil, and
the rest of the repository tests.

In the PR description, show reproducible before-and-after results for code
changes and attach before-and-after screenshots for UI changes. Keep the
diff tidy by removing unnecessary files and dead, redundant, or superseded
code. Prose comments in code are banned. Every PR must satisfy the
Vibestack requirements and TypeScript conventions before merge.
[Contributing guide](CONTRIBUTING.md#pull-requests) · [Agent procedure](AGENTS.md#pull-requests)
