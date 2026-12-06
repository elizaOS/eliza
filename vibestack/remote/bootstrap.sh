#!/usr/bin/env bash
# Box prerequisites for `vibestack remote`, run once per box (and again when
# this file changes): base packages, Node, pnpm, Java for Apalache, .NET for
# Dafny (x86_64), a user systemd manager, and the laptop's home directory path
# so worktrees live at the same absolute path on both machines.
#   bash bootstrap.sh <node-version> <laptop-home>
#   bash bootstrap.sh node <node-version> <directory>   one more Node, for a project that pins its own
set -euo pipefail
umask 022
LOCAL_BIN="$HOME/.local/bin"
export PATH="$HOME/.vibestack/node/bin:$LOCAL_BIN:$PATH"
note() { printf '\033[2m[remote] box: %s\033[0m\n' "$*" >&2; }
die() { printf '[remote] box: %s\n' "$*" >&2; exit 2; }

# --------------------------------------------------------------------- node
# install_node <vX.Y.Z> <dir>: that exact Node, with pnpm, at <dir>. Built
# beside <dir> on its device and renamed into place, so <dir> is whole
# whenever it exists, whatever stops this script.
install_node() {
  local want="$1" dir="$2" arch stage
  [[ "$want" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] && [ -n "$dir" ] || die "usage: bootstrap.sh node <vX.Y.Z> <directory>"
  if [ "$("$dir/bin/node" -v 2>/dev/null || true)" = "$want" ] && [ -x "$dir/bin/pnpm" ]; then return 0; fi
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "unsupported arch $(uname -m)" ;; esac
  note "installing node $want ($arch)"
  mkdir -p "$(dirname "$dir")"
  # What an install that was cut off left behind.
  find "$(dirname "$dir")" -maxdepth 1 -name "$(basename "$dir").part-*" -mmin +60 -exec rm -rf {} +
  stage="$(mktemp -d "$dir.part-XXXXXX")"
  (
    trap 'rm -rf "$stage" "$stage.old"' EXIT
    chmod 755 "$stage"
    curl -fsSL --retry 3 --retry-all-errors "https://nodejs.org/dist/$want/node-$want-linux-$arch.tar.xz" | tar -xJ -C "$stage" --strip-components 1
    # npm starts through `env node`, and installs into the prefix of the Node
    # it finds. Node 25+ no longer bundles corepack; pnpm 10 switches itself
    # to the version a project's packageManager field pins.
    PATH="$stage/bin:$PATH" npm install -g --silent pnpm@10 >&2
    [ "$("$stage/bin/node" -v)" = "$want" ] || die "node $want does not run"
    PATH="$stage/bin:$PATH" pnpm -v >/dev/null || die "pnpm does not run on node $want"
    if [ -e "$dir" ]; then mv "$dir" "$stage.old"; fi
    mv "$stage" "$dir"
  )
}

# ---------------------------------------------------------------- bootstrap
# bootstrap <node-version>: install the shared toolchain once per box.
cmd_bootstrap() {
  local want="$1" laptop_home="${2:-}" have=""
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
  # Each exact version lives in its own directory, ~/.vibestack/node-<version>;
  # ~/.vibestack/node links to the one the agent runs on. A directory left by
  # an older bootstrap moves beside the others and the link follows it at
  # once, so a command running on this box keeps its Node; the link turns to
  # the wanted version only when that is whole, pnpm included.
  local root="$HOME/.vibestack"
  if [ -d "$root/node" ] && ! [ -L "$root/node" ]; then
    have="$("$root/node/bin/node" -v 2>/dev/null || true)"
    if [[ "$have" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      if [ -e "$root/node-${have#v}" ]; then mv "$root/node" "$root/node.replaced-$$"; else mv "$root/node" "$root/node-${have#v}"; fi
      ln -s "node-${have#v}" "$root/node"
      rm -rf "$root/node.replaced-$$"
    else
      rm -rf "$root/node"
    fi
  fi
  install_node "$want" "$root/node-${want#v}"
  if [ "$(readlink "$root/node" 2>/dev/null || true)" != "node-${want#v}" ]; then
    ln -s "node-${want#v}" "$root/node.next-$$"
    mv -T "$root/node.next-$$" "$root/node" 2>/dev/null || { rm -f "$root/node.next-$$"; ln -sfn "node-${want#v}" "$root/node"; }
  fi
  # Node 25+ ships no corepack, which `corepack pnpm@<version>` needs on plain SSH boxes. Its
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
  if [ -n "$laptop_home" ] && [[ "$laptop_home" =~ ^/(Users|home)/[A-Za-z0-9._-]+$ ]] && [ "${laptop_home##*/}" != "." ] && [ "${laptop_home##*/}" != ".." ] && [ ! -w "$laptop_home" ]; then
    if ! { sudo -n mkdir -p "$laptop_home" && sudo -n chown "$(id -u):$(id -g)" "$laptop_home"; } 2>/dev/null; then
      note "cannot create $laptop_home; worktrees will live under ~/vs"
    fi
  fi
  echo ok
}

case "${1:-}" in
  node) install_node "${2:-}" "${3:-}" ;;
  *) cmd_bootstrap "$@" ;;
esac

