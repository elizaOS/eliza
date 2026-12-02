#!/usr/bin/env bash
# Box prerequisites for `vibestack remote`, run once per box (and again when
# this file changes): base packages, Node, pnpm, Java for Apalache, .NET for
# Dafny (x86_64), a user systemd manager, and the laptop's home directory path
# so worktrees live at the same absolute path on both machines.
#   bash bootstrap.sh <node-version> <laptop-home>
set -euo pipefail
umask 022
LOCAL_BIN="$HOME/.local/bin"
export PATH="$HOME/.vibestack/node/bin:$LOCAL_BIN:$PATH"
note() { printf '\033[2m[remote] box: %s\033[0m\n' "$*" >&2; }
die() { printf '[remote] box: %s\n' "$*" >&2; exit 2; }

# ---------------------------------------------------------------- bootstrap
# bootstrap <node-version>: install the shared toolchain once per box.
cmd_bootstrap() {
  local want="$1" laptop_home="${2:-}" have="" arch
  [[ "$want" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid node version: $want"
  mkdir -p "$LOCAL_BIN" "$HOME/.vibestack"
  # Required to run anything, then optional: Java for Apalache (quint verify) and
  # .NET 8 for Dafny, which ships for x86_64 only. A missing optional package
  # costs one stage, never the box.
  local -a required=() optional=()
  command -v git >/dev/null || required+=(git)
  command -v curl >/dev/null || required+=(curl ca-certificates)
  command -v xz >/dev/null || required+=(xz-utils)
  command -v cc >/dev/null || optional+=(build-essential python3)
  command -v java >/dev/null || optional+=(openjdk-21-jre-headless)
  if [ "$(uname -m)" = x86_64 ] && ! command -v dotnet >/dev/null; then optional+=(dotnet-sdk-8.0); fi
  if [ "${#required[@]}" -gt 0 ] || [ "${#optional[@]}" -gt 0 ]; then
    if command -v apt-get >/dev/null && sudo -n true 2>/dev/null; then
      note "installing ${required[*]} ${optional[*]}"
      sudo -n DEBIAN_FRONTEND=noninteractive apt-get update -qq >&2 || note "apt-get update failed"
      if [ "${#required[@]}" -gt 0 ]; then
        sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${required[@]}" >&2 || die "could not install ${required[*]}"
      fi
      if [ "${#optional[@]}" -gt 0 ]; then
        if ! sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${optional[@]}" >&2; then
          local package
          for package in "${optional[@]}"; do
            sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$package" >&2 || note "could not install $package"
          done
        fi
      fi
    elif [ "${#required[@]}" -gt 0 ]; then
      die "install ${required[*]} on this box (no apt-get with passwordless sudo here)"
    else
      note "skipping ${optional[*]}: no apt-get with passwordless sudo"
    fi
  fi
  if [ -x "$HOME/.vibestack/node/bin/node" ]; then have="$("$HOME/.vibestack/node/bin/node" -v)"; fi
  # Same major as the laptop is enough: following every patch release would
  # reinstall Node and pnpm, and so every box's node_modules, after each update.
  if [ "${have%%.*}" != "${want%%.*}" ]; then
    case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "unsupported arch $(uname -m)" ;; esac
    note "installing node $want ($arch)"
    local tmp; tmp="$(mktemp -d)"
    curl -fsSL "https://nodejs.org/dist/$want/node-$want-linux-$arch.tar.xz" | tar -xJ -C "$tmp"
    rm -rf "$HOME/.vibestack/node" && mv "$tmp/node-$want-linux-$arch" "$HOME/.vibestack/node" && rm -rf "$tmp"
  fi
  # Node 25+ no longer bundles corepack. pnpm 10 switches itself to the
  # version a project's packageManager field pins.
  if ! [ -x "$HOME/.vibestack/node/bin/pnpm" ]; then
    note "installing pnpm"
    "$HOME/.vibestack/node/bin/npm" install -g --silent pnpm@10 >&2
  fi
  # Nor corepack, which `corepack pnpm@<version>` needs on plain SSH boxes. Its
  # package also ships a pnpm bin, so it gets its own prefix and only
  # `corepack` is linked, leaving pnpm 10 in place.
  if ! [ -x "$LOCAL_BIN/corepack" ]; then
    if "$HOME/.vibestack/node/bin/npm" install -g --silent --prefix "$HOME/.vibestack/corepack" corepack@0.34 >&2; then
      ln -sf "$HOME/.vibestack/corepack/bin/corepack" "$LOCAL_BIN/corepack"
    else
      note "could not install corepack"
    fi
  fi
  # Services and `systemd-run --user` need a user manager that outlives SSH sessions.
  if command -v loginctl >/dev/null && [ -d /run/systemd/system ]; then
    sudo -n loginctl enable-linger "$USER" >/dev/null 2>&1 || true
  fi
  # Mirror the laptop's home path (e.g. /Users/me) so worktree paths match.
  if [ -n "$laptop_home" ] && [[ "$laptop_home" =~ ^/[A-Za-z0-9._/-]+$ ]] && [ ! -w "$laptop_home" ]; then
    if ! { sudo -n mkdir -p "$laptop_home" && sudo -n chown "$(id -u):$(id -g)" "$laptop_home"; } 2>/dev/null; then
      note "cannot create $laptop_home; worktrees will live under ~/vs"
    fi
  fi
  echo ok
}

cmd_bootstrap "$@"

