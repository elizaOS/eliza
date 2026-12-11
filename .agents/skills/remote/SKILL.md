---
name: remote
description: Set up, use and debug vibestack remote boxes (boat.dev sandboxes or SSH VMs) that run a repository's installs, builds, tests, proofs and dev servers while agents stay local. Use before enabling a repository, when a command prints [remote] lines or exits 75, when editing vibestack.json remote, when cleaning up worktrees, and when an agent itself runs in a cloud container.
---

# Remote boxes

In an enabled repository the `pnpm`, `npx`, `pnpx` and `vsr` shims send each
heavy command to a remote Linux box: a boat.dev sandbox, one per worktree, or
an always-on machine you reach over SSH, which each worktree sticks to.
Agents, inference and git stay on this machine; outside an enabled repository
the shims run the real binary. `vibestack-remote <command>` is the same as
`pnpm exec vibestack remote <command>`; `vibestack-remote help` lists them all.

## When

| When | Run |
|---|---|
| New machine | `setup`, then `add boat` or `add ssh <host>` |
| New repository | `enable`, then `doctor` |
| After editing `vibestack.json` `remote` | `doctor`, in an enabled repository: commands ignore unknown keys, and `doctor` checks only the `vibestack.json` block |
| A command prints `[remote]` lines or exits 75 | [Failures](#failures) |
| Out of memory, or limits to tune | `stats`, then `stats --write` |
| After `vibestack clean --apply` | `gc`; show the user what it lists as unrecorded, and run `gc --yes` only when they ask |
| What is running, or what it costs | `status` (never starts a sandbox), or `runs` / `attach [run] [--tail N]` / `cancel [run]` (`vsr status`, `vsr runs`, `vsr attach`, `vsr cancel` in an enabled repo) |
| Leaving remote | `disable` |

`setup`, `add`, `enable` and `disable` change this machine or open a browser
login, and `gc --yes` and `destroy` delete sandboxes: propose them to the user
and run them only when asked.

## Set up a machine

- **`setup`** copies the client to `~/.local/share/vibestack/remote/<digest>`
  (a `current` link names the live one) and writes the shims and the
  `vibestack-remote` command to `~/.local/bin`, or `$VIBESTACK_BIN_DIR`. It
  leaves a file there that is not its own alone. It also writes a marked
  block into `~/.zshenv` and `~/.bash_profile` (or `~/.profile`) that puts that
  directory on PATH and makes `pnpm`, `npx`, `pnpx` and `vsr` shell functions
  calling the shims, so a command that puts another Node's `bin` first
  (`nvm use 26`, `export PATH=...`) still runs on the box; outside an enabled
  repository a shim runs the next program of its name on PATH, as before. Run it from a vibestack checkout
  (`pnpm exec vibestack remote setup`) or anywhere once installed; the
  installed client reinstalls from the checkout it came from, so rerun it
  after updating vibestack. `doctor` says when the client is stale.
- **`add boat [--max-type small|default|large|xlarge] [--idle-minutes N] [--name N]`**
  installs the boat CLI if needed, logs in through the browser and records
  the largest type the plan allows. Types, all x86_64 Ubuntu 24.04: `small`
  2 vCPU and 4 GB, `default` 4 and 8, `large` 8 and 16 (twice the `default`
  rate), `xlarge` 16 and 32. The $20 plan reaches `large`; `xlarge` needs the
  $100 plan. A sandbox stops after 30 idle minutes unless `--idle-minutes`
  says otherwise; running jobs renew it on the box with `boat extend <id>`.
- **`add ssh <host> [--name N] [--user U] [--port P] [--identity FILE] [--provider NAME]`**
  adds a box to the `pool` provider (or `--provider`) and probes its
  architecture, CPUs and memory. The box needs `apt-get` with passwordless
  sudo, or git, curl and xz already installed; x86_64 for Dafny; systemd with
  linger for per-run memory limits; and sudo to mirror this machine's home
  path, without which worktrees live under `~/vs/<key>`. Node and pnpm install
  themselves on the first command, and Java and .NET where `apt-get` can.
- **Machine config** is `~/.config/vibestack/remote.json` (mode 0600):
  `defaultProvider`, `providers`, `homeFiles` (copied to each box's home when
  they change; by default `.config/vibestack/turbo-cache.json`, which shares
  the Turbo remote cache, stripping `writeToken` when `boxToken` is present so
  boxes write only to the `box/` namespace), `sharedCache.spec` (`"rw"`, `"r"`
  or `"off"`; default `"rw"` when `boxToken` is set) and `onUnavailable`,
  `"fail"` (the default) or `"local"` to run a command here when no box can.

## Enable a repository

- **`enable [--provider NAME] [--box NAME] [--config FILE]`** writes
  `vibestack-remote.json` in the git common dir, so every worktree and branch
  of the repository is covered. `--box` pins one box of an SSH pool.
  `--config` stores FILE's `remote` block for branches that have none; a
  branch's own block wins over it.
- **`doctor`** checks end to end: the shim first on PATH, the client current,
  a provider, the repository enabled (it stops at the first of these two that
  fails), the `vibestack.json` `remote` block parsed strictly, the
  project's needs (and on boat whether the largest fits the plan), then SSH,
  architecture, toolchain, memory limits and a `gh` token.
- **`disable`** removes the marker; commands run here again.

## Configure what the project needs

The project commits what it needs in `vibestack.json` `remote` (or
`package.json` `vibestack.remote`, which `doctor` does not check), never where
it runs:

| Key | Default | Means |
|---|---|---|
| `memoryGb`, `cpus` | 6, 4 | what each run reserves to start; it may grow into what other runs have not reserved |
| `commands.<script>` | | `memoryGb`, `cpus`, `watch`, `local`, `timeoutMinutes`, `stallMinutes` for one script or subcommand; `"*"` matches any |
| `include` | `**/.env`, `**/.env.*`, `**/.dev.vars`, `**/.dev.vars.*` | ignored files that travel both ways: secrets |
| `outputs` | `gen/**`, `**/gen/**` | ignored files that only come back |
| `lazyOutputs` | `gen/traces/**`, `**/gen/traces/**` | ignored or generated files a run writes that stay on the box until `vsr pull` asks for them |
| `env` | none | a variable name copied from the invoking shell, or `NAME=value`, which wins over the shell |
| `setup` | `pnpm install --frozen-lockfile --prefer-offline` | runs step by step when `setupInputs`, Node or store change or `node_modules` is missing; a plain install step followed by another step runs only when what it installs changes (lockfiles, manifests, `.npmrc`, pnpmfile, patches) |
| `setupInputs` | the lockfile, `pnpm-workspace.yaml`, `package.json`, `.npmrc`, `patches/**` | |
| `provision` | `vibestack doctor --install` for vibestack and a project on it; otherwise Playwright's Chromium where the root `package.json` declares Playwright, and Quint's evaluator where the lockfile has Quint | installs box tools; runs when commands, lockfiles among `setupInputs`, `provisionInputs` or tool homes change |
| `provisionInputs` | `**/vibestack/doctor.ts` | files beside lockfiles that decide what `provision` installs |
| `start` | none | runs once per box boot in each worktree after setup and provision (e.g. a local database) |
| `node` | `26.13.1` | exact Node version on the box, installed side by side |
| `timeoutMinutes` | 1440 | a run that is not watched stops this long after its command starts (preparation has a 3-hour bound) |
| `stallMinutes` | 45 | a run that is not watched stops if its processes write nothing and use under 2% of one core for this long |
| `detachHours` | 12 | how long a watched dev server outlives a silent client |

- Scripts named `dev`, `start`, `serve`, `preview`, `studio`, `storybook` or
  `watch` are watched: no timeout, live sync, a 2 GB reservation.
- A run reserves at most 2 GB to be admitted unless its command names its own
  `memoryGb`, which it then reserves in full. It is admitted once what the other runs
  take (each its reservation or what it holds, whichever is more) leaves that much of
  the 90% of the box runs share. Its limit is then what the box can spare beside them,
  never less than it reserved, and rises as they end. The box is sized so the largest
  command fits in that 90%.
- Inside a run, `vibestack check`'s programs and turbo's tasks start in turn once the
  memory left covers each one's peak, learned per program and task under
  `$XDG_CACHE_HOME/vibestack/memory`, beside what started ones may still grow by and the
  one that has waited longest; the first in a run always starts. A task learns only what
  it holds beside the programs it starts under their own leases, swapped pages included.
- Numbers are positive and bounded, globs relative without `..`, `env`
  entries a valid variable name or `NAME=value`.
- **Target-aware auto-presets (`vibestack/remote/presets.ts`):**
  Before applying committed `vibestack.json` `remote` settings (which always
  override), Vibestack inspects the repository's manifests and `spec.owners` to
  layer deterministic non-secret presets (union-merged in hybrid repos):
  - **Rust (`Cargo.toml` / `lang: "rust"`):** `cargo fetch --locked` when
    `Cargo.lock` exists (otherwise `cargo fetch`),
    `lazyOutputs: ["target/**", "**/target/**"]`, `sccache` +
    `rustup component add clippy rustfmt` provisioning,
    `env: ["RUSTC_WRAPPER=sccache", "CARGO_INCREMENTAL=0"]`, `memoryGb: 8`.
  - **Python (`pyproject.toml` / `lang: "python"`):** `uv sync --frozen` when
    `uv.lock` exists (otherwise `uv sync`),
    `lazyOutputs: [".venv/**", "**/.venv/**", "**/__pycache__/**"]`, `uv` +
    `ruff` + `pyright` provisioning, `memoryGb: 6`.
  - **EVM / Foundry (`foundry.toml` / `lang: "solidity"`):**
    `forge install --no-commit`, `lazyOutputs: ["out/**", "cache/**"]`,
    `foundryup`/`halmos` provisioning, `memoryGb: 8`.
  - **Solana (`Anchor.toml` / `lang: "solana"`):** `cargo fetch --locked` when
    `Cargo.lock` exists (otherwise `cargo fetch`),
    `lazyOutputs: ["target/**"]`, `sccache` + `rustup component add clippy rustfmt`
    + `solana`/`cargo-build-sbf` presence check (noting optional `anchor`),
    `memoryGb: 10`, `cpus: 4`.
  - Run polyglot checks, packaging, QA, and emulator audits remotely with
    `vsr vibestack check [--only <stage|owner>] [--frozen]`,
    `vsr vibestack package --dry-run --json`,
    `vsr vibestack doctor --install`,
    `vsr vibestack qa run --changed --json`, `vsr vibestack emulate audit --json`,
    `vsr cargo …`, `vsr uv …`, or `vsr forge …`.
- **Linux vs macOS boundary:** Remote boxes are Linux x86_64. `vibestack device`
  and a project's `cli device` script always run locally, and macOS-only native builds
  (Xcode, SwiftUI, `xcodebuild`, Capacitor iOS, iOS Simulator) stay local or run
  on macOS CI runners (`native-macos` in `.github/workflows/fuzz.yml`).

## Develop on a box

- **What runs here.** pnpm's own bookkeeping (`config`, `store`, `env`,
  `login` and the like), `vibestack remote`, `worktrees` and `clean`, a
  project's `cli device` script, and any command marked `local: true`. All
  but pnpm's bookkeeping need a local install, which a remote worktree may
  lack: `VIBESTACK_REMOTE=off pnpm install` makes one. Everything else that
  goes through a shim runs on the box; `pnpx` becomes pnpm's `dlx`, and
  `vsr <command>` (or `vibestack-remote run -- <command>`) sends any other.
- **Sync out.** Before each command the worktree, tracked, untracked and
  `include` files, is snapshotted with a private index and only new objects
  are pushed. A box that lacks commits origin has fetches them from origin
  itself, with a `gh auth token` the client sends for that fetch only, and this
  machine sends only its own commits; it never uploads more than 50 MB of
  untracked files and history the box lacks together unless
  `VSR_UPLOAD_HISTORY=1` asks. Files over 50 MB stay here, submodules go in
  their committed state, and an untracked nested git repository is not sent:
  make it a submodule, or ignore it.
- **Sync back.** Files the command writes come back when it exits, except
  `lazyOutputs`: one `[remote] N files … stayed on the box` line says when
  those changed, and `vsr pull` brings them all, `vsr pull '<glob>'` the ones
  the glob matches, relative to the current directory. A file you edited
  meanwhile keeps your version; the box's goes under
  `vibestack-remote/kept/<run>/` in the worktree's git dir. The box never
  pushes: commit and push here.
- **Setup, provision and start.** Setup runs step by step under the worktree's
  lock; provision runs under a box-wide lock when its commands, lockfiles or
  tool homes change; `start` runs once per box boot in each worktree after
  both. All three run with `CI=true` and the run's memory limit; an install
  command (`pnpm install`, `pnpm add`) skips them unless `node_modules` came
  from another Node or store. Worktrees on a box share one pnpm store, one
  Turbo local cache and one per-repo spec pool in `<laptop home>/.vibestack-depot`
  (plus cross-box spec packs when `boxToken` is set). On boat, new worktrees
  start from the repository's image, saved in the background after a green run
  when it has fallen behind (at most every 6 hours); `template --refresh` saves
  one now, and `status` and `doctor` show its age and the last save's failure. A
  save keeps the image it replaced until the next save removes it.
- **Dev servers.** Every command's listening ports are forwarded to
  `localhost` while it runs (other than a watched command's, after its first 3
  seconds), on the same port when it is free here, else that port plus 1000 or
  any free one. Only a watched command announces them as
  `[remote] http://localhost:PORT`. Your edits reach the box while it runs.
- **Like a local process, that survives you.** Piped stdin reaches the command
  and Ctrl-C stops it. Each run is a box-side job with an on-disk journal that
  outlives dropped SSH links and client timeouts: the client reconnects and
  replays missed output once. SIGTERM or SIGHUP detaches a check, build or test
  (exit 75); running the same command again on the same files (even after a
  commit) reattaches, or collects its result for an hour after it ended, until
  one command has taken it; after that the same command runs anew, and `attach`
  still collects it for 7 days. Another command on other files leaves it
  running, on a mix of both, and its files do not come back; the same command
  run again replaces it. A client that cannot reach the box detaches after 30
  minutes awake, never counting a sleep of this machine. `runs`, `attach`,
  `cancel` and `pull` (or `vsr runs` / `attach` / `cancel` / `pull`; `vsr status`, `vsr --help`) inspect
  or control jobs.
- **On the box** `VIBESTACK_REMOTE_SIDE=1` turns the shims off, the Turbo
  remote cache is shared, and the box's Chrome is passed as `CHROME` for
  Bombadil: a repository whose turbo.json is strict lists `CHROME` in
  `globalPassThroughEnv`, or a page explore turbo starts there uses Playwright's
  Chromium, which can time out loading the page (`doctor` says so).
- **Inspect** with `status`, `shell` (a login shell in the worktree on its
  box) and `VIBESTACK_REMOTE_DEBUG=1`, which traces each phase.

## Memory

Each run gets a systemd user scope capped at its limit, so one runaway proof
cannot take down the others. When its command exits, the runner stops that
scope, including detached services, before releasing the memory reservation.
A run is admitted when what is already reserved
leaves room; a run alone always starts, and after 10 minutes of waiting it
starts with what is left, at least 1 GB. A command asking for more than the
box has runs with the box's limit. `stats` suggests each command's p95 peak
plus 30%, never more than 90% of the largest box, from the runs recorded in
`~/.cache/vibestack/remote/runs.jsonl`; `--write` merges the suggestions into
`remote.commands`.

## Failures

| `[remote]` says | Do |
|---|---|
| `detached: … keeps running on the box` (exit 75) | run the same command again to reattach or collect its result (or `vsr attach`) |
| `the box cannot keep itself on` | box self-renewals are failing; stay attached or reattach promptly after exit 75 |
| `no box available: …` (exit 75) | wait a minute and retry once, then run `doctor` and report it |
| `the box no longer has this run` (exit 75) | run the command again |
| `need … GB; … reserved by N run(s)`, `reconnecting` | it is queued or still running: wait, never interrupt or rerun it |
| `no room after N min …` | it started with less memory than it asked for |
| `no remote provider is configured`, `add a provider first` | `add boat` or `add ssh <host>` |
| `not inside a git worktree` | run it inside one |
| `no box available: box bootstrap failed: …` (exit 75) | retrying will not help: give the SSH box passwordless sudo, or git, curl and xz, and use x86_64 for Dafny |
| `setup failed with exit N` (or `provision`, `start`) | fix that command in `remote.setup`, `provision` or `start` |
| `setup ran out of memory at its N GB limit` (or `provision`, `start`) | they run under the project's largest command's `memoryGb`: raise `remote.memoryGb` or that command's |
| `out of memory: … hit its … limit while other runs held the rest` | raise `remote.commands.<script>.memoryGb` (`stats` suggests one) so it waits for that much |
| `out of memory: the runs on this box together filled the memory they share` | nothing in the command: run it again; a new run waits for what the others hold |
| `out of memory: … used all … a run may have on this box` | it outgrew even what zswap could compress: run fewer tasks or test workers at once, `TURBO_CONCURRENCY`, `VITEST_MAX_WORKERS` in `remote.env` |
| `box: zswap, cgroup controls or passwordless sudo unavailable: memory overflow cannot be compressed` | the box cannot compress memory past a limit; learned peaks still keep runs within it |
| `timed out after N minutes` | raise `remote.commands.<script>.timeoutMinutes`, or the top-level `remote.timeoutMinutes` for every command |
| `stopped: nothing written and under N s of CPU used in N minutes` | raise `remote.commands.<script>.stallMinutes`, or `remote.stallMinutes` for every command |
| `the shared cache at … does not accept this machine's boxToken` | deploy the cache worker with `CACHE_BOX_TOKEN` set to that token |
| `cannot run X in …` (exit 127 or 126) | the program is not on the box's PATH |
| `kept your local edits to …` | yours stayed; compare with the box's copy it names |
| `not sent (over 50 MB)`, `uncommitted changes in … are not sent` | commit, shrink or `include` what the box needs |
| `could not fetch …; this machine uploads what the box lacks instead` | `gh auth login` lets the box fetch it from GitHub next time |
| `not uploading N MB to the box` (exit 75) | it names the part: untracked files (most under one directory: build output that belongs in `.gitignore`) or history the box lacks; the user's to decide: report it; `VSR_UPLOAD_HISTORY=1` before the command uploads it |
| `N files … stayed on the box` | `vsr pull '<glob>'` brings back the ones you need to read |
| `another command moved this worktree to other files on the box` | that run goes on, on a mix of both, and its files are not brought back: run it again for a verdict on the files you have |
| `cannot reach boat (…); trying again for a minute` | this machine has no network yet; it retries by itself |
| `… the largest your boat plan allows, it runs alone …`, `sandbox … is X; this project wants Y` | nothing to change: the command runs alone with the whole box, its tasks waiting for room; `destroy` recreates the box at the new size |
| `ssh boxes are always on`, `ssh boxes are not created by vibestack` | `stop` and `destroy` are boat's; manage SSH boxes with their host |
| `vibestack.json: remote …` | fix the block, then `doctor` |

`VIBESTACK_REMOTE=off` runs one command here, and what it starts: the shim puts
`/vibestack-remote-off` on PATH, which task runners such as turbo pass on when they drop
the variable (a `VIBESTACK_REMOTE` that is set wins over it: `VIBESTACK_REMOTE=on`). Never use it for builds, tests or proofs, nor write it into a prompt or
brief for other agents; it is for making the local install that `worktrees`, `clean`
and `remote` need (`VIBESTACK_REMOTE=off pnpm install`).

## Clean up and cost

- A boat sandbox is created by its worktree's first command, stops after its
  idle minutes and resumes on the next command. `stop` and `destroy` act on
  the current worktree's.
- `vibestack clean` removes worktrees, never sandboxes. After
  `vibestack clean --apply`, run `gc`: it deletes the sandboxes whose
  worktree is gone, and lists as unrecorded the `vs …` sandboxes this machine
  has no record of. Those may be live sandboxes of the user's other machine,
  with a run in progress, so `gc --yes`, which deletes them, is the user's
  call. A `vs …` sandbox stopped longer than `deleteStoppedAfterHours` (the
  boat provider's setting in `remote.json`, default 168: a week, as long as a result waits for `vsr attach`) is deleted by `gc`,
  which also runs by itself every 6 hours after a command: a stopped sandbox
  keeps its disk, and the worktree's next command makes a new one from the image.

## Where state lives

- **This machine:** the client in `~/.local/share/vibestack/remote`, the
  config in `~/.config/vibestack/remote.json`, caches (run records, sandbox
  ids, box assignments, locks) in `~/.cache/vibestack/remote`, SSH control
  sockets in `~/.cache/vibestack/cm`; the marker in the git common dir, the
  private index and `kept/` in each worktree's git dir. `XDG_DATA_HOME`,
  `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` move the first three.
- **The box:** `~/.vibestack/repos/<repo>.git`, shared by the repository's
  worktrees; each worktree at this machine's path; run state, reservations
  and run records under `~/.vibestack`.

## Agents running in a cloud container

The remote runner serves agents on a laptop. An agent that itself runs in a
cloud container (Codex cloud, Claude Code on the web, a devcontainer) has no
shims and no marker, so the rest of this skill does not apply: the container
is the box, and whoever sets up the environment does what a box's setup and
provision do.

### Set it up

Everything goes in the environment's setup script (a devcontainer's
`postCreateCommand`), the phase with network access: Codex cloud's agent phase
has none by default, and Claude Code only reads `CLAUDE.md`, the skills and
the hooks once `pnpm install` has made them, since they are git-ignored links
`vibestack/skill-links.ts` writes. Set it up as a box is provisioned
(`defaultProvision` in `vibestack/remote/client.ts`) and as CI does
(`.github/actions/setup/action.yml`):

1. Node 26, and pnpm 10, which switches itself to the version
   `packageManager` pins; then `pnpm install`, which writes those links.
2. `node vibestack/spec.ts doctor --install`: Dafny and its Z3,
   which need x86_64; Quint's evaluator, from its release rather than the
   GitHub API Quint's own first-run download asks, which limits the
   addresses containers share; and Chromium, with the system libraries it
   cannot launch without, as root or with sudo: a sudo that asks for a
   password asks on the terminal, and with no terminal `doctor` names the
   `sudo` command to run.
3. Each command the project commits in `vibestack.json` `remote.setup`,
   `provision` and `start`, and each `remote.env` variable as the
   environment's variable or secret: a box runs and sets these, and no box
   is here.

It reaches the npm registry (or the one `.npmrc` names), `github.com` and
`release-assets.githubusercontent.com`, `cdn.playwright.dev` and
`playwright.download.prss.microsoft.com`, and the distribution's package
mirrors. Java 17+ is only for the optional exhaustive `quint verify`
(SPEC.md, "Checking harder"); `pnpm check` never runs it.

When a setup is missing, say so to the user and name the step: an agent
phase without network cannot finish it.

### Develop there

- Run `node vibestack/spec.ts doctor` first. A `✗` line fails it, and a `!` on
  its `quint` or `chromium` line is a tool still missing, not a pass, though
  it exits 0: `doctor --install` installs Dafny, Quint's evaluator and
  Chromium.
- Then `pnpm check`. A fresh container has no Turbo or spec cache, so the
  first check runs every stage; a `~/.config/vibestack/turbo-cache.json` with
  `apiUrl` and `boxToken` alone shares the Turbo remote cache where the agent
  phase has network.
- Studio and the app's `localhost` are not reachable from the user's
  browser: skip Studio's link, and say what ran instead of offering a URL.
- The deliverable is a pushed branch or a pull request; the container goes
  away with whatever is not pushed.
