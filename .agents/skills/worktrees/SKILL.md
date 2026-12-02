---
name: worktrees
description: Create, find and clean up git worktrees and the leftovers agents keep. Use before starting parallel work in a worktree, after a pull request merges, at the end of a session, and whenever the disk is filling up.
---

# Worktrees

Every worktree of a repository is listed in `.worktrees.json` at the main
worktree's root, ignored by git: its path, branch, base, creation time,
purpose and the agent that made it. `git worktree list` is the truth; each
`vibestack worktrees` or `vibestack clean` adopts a worktree the registry
lacks and drops one git no longer has. Both are commands of the `vibestack`
tool: run them as `pnpm exec vibestack …`, adding `--json` for a script.

## When

| When | Run |
|---|---|
| Before parallel work | `vibestack worktrees`, to reuse a worktree that fits; else `vibestack worktrees add <name> --purpose "<what it is for>"` |
| Working in a worktree your agent made its own way | `vibestack worktrees note <path> "<what it is for>"` straight away |
| After a pull request merges | `git fetch --prune`, then `vibestack clean` and `vibestack clean --apply` |
| At the end of a session | `vibestack clean`, and say in your report what it can reclaim |
| The disk is filling up | `vibestack clean --idle --orphans --machine`; read every line before adding `--apply` |

## Classes

`vibestack clean` gives each worktree one class and removes only `prunable`
and `integrated` by default: `idle` with `--idle`, and the agents' orphans
with `--orphans`. It never removes the main worktree, the one it runs in, a
locked one (an agent holds it), one that another worktree sits inside, one with uncommitted or untracked changes
(whatever `status.showUntrackedFiles` says), one used in the last hour, or a
long-lived branch (`main`, `master`, `develop`, `trunk`, `stable`,
`release/*` and the base's own name). Removing a worktree deletes its ignored
files too: `node_modules`, builds and local environment files.

| Class | Means | Removed |
|---|---|---|
| `moved` | its repository moved, so git's links to it broke | never: `--apply` relinks it with `git worktree repair` |
| `holds` | another worktree of the repository is inside its directory, where removing it would delete that one's files | never |
| `offline` | its directory is missing but may be on a disk that is not mounted | never |
| `prunable` | its directory is gone for certain | by default, with `git worktree remove` |
| `stranded` | its directory is gone, but its detached `HEAD` holds commits no branch, tag or remote has | never: `git branch <name> <head>` keeps them, and it is `prunable` after |
| `integrated` | commits were made in it, and its head is in the base branch: merged, cherry-picked, squashed (merging it changes nothing), or a merged pull request's head. A fresh checkout of the base is not | by default, with `git worktree remove`, and its branch |
| `idle` | clean, every commit pushed, untouched for 14 days (`--days`) | with `--idle`; the branch stays |
| `gone` | its upstream was deleted but its commits are not in the base | never: read it and decide |
| `orphans` | a directory under `~/.codex/worktrees` or `~/.gemini/antigravity/worktrees` that holds no clone and whose every `.git` names a repository no longer at its path for certain: not one this repository can relink, nor one on an unmounted disk. A repository moved without its worktrees looks the same from another one: run `vibestack clean --apply` in it first, which relinks them | with `--orphans` |

Sizing orphans and the rest of the machine is slow, so it waits for a flag:
`--orphans` sizes the orphans, and `--machine` also sizes what else fills the
disk (transcripts, sessions, emulator images, caches), each with the command
that frees it. `vibestack clean` deletes none of those; tell the user what
they take.

## Habits

- Create a worktree with `vibestack worktrees add`, or in your agent's own
  place (`claude --worktree`, Codex's worktrees). Never in `/tmp` or a
  session's scratch directory: it is lost on reboot and leaves git a dead
  entry.
- Give each worktree a purpose, so whoever finds it knows whether it is done:
  `add` records it, and `note` does for one your agent made.
- Never `rm -rf` a worktree, and never `git worktree prune` after moving a
  repository: `git worktree repair` relinks it. `git worktree remove` refuses
  one with changes; `vibestack clean --apply` uses it.
- Remove your worktree once its pull request merges.
- `vibestack doctor` counts the stale worktrees; zero is the goal.
