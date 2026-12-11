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

# ------------------------------------------------------------------ memory
# memory_overflow: a run that outgrows its memory limit is slowed, its coldest
# pages compressed in RAM (zswap), rather than killed. zswap is turned on at
# every boot; the user's runs may swap (a box image may forbid it to every
# user); and, when disk space allows, swap slots are reserved up to the amount
# of RAM on the box. Each Vibestack scope enables swap only with writeback disabled.
# Needs passwordless sudo; without it runs stay as they were.
memory_overflow() {
  if ! { [ -d /sys/module/zswap ] && [ -f /sys/fs/cgroup/user.slice/memory.zswap.writeback ] && command -v systemctl >/dev/null && sudo -n true 2>/dev/null; }; then
    note "zswap, cgroup controls or passwordless sudo unavailable: memory overflow cannot be compressed"
    return 0
  fi
  # zsmalloc packs compressed pages densely (the zbud default holds two to a page). With no shrinker zswap moves
  # nothing to the disk on its own; a page it cannot hold goes to the disk only from a cgroup that allows that, and
  # each run's scope does not, while the rest of the box may.
  printf 'w /sys/module/zswap/parameters/%s\n' 'zpool - - - - zsmalloc' 'compressor - - - - zstd' 'max_pool_percent - - - - 25' 'shrinker_enabled - - - - N' 'enabled - - - - Y' \
    | sudo -n tee /etc/tmpfiles.d/vibestack-zswap.conf >/dev/null || note "could not keep zswap on across boots"
  sudo -n systemd-tmpfiles --create /etc/tmpfiles.d/vibestack-zswap.conf 2>/dev/null || note "could not apply the zswap settings"
  if [ "$(cat /sys/module/zswap/parameters/enabled 2>/dev/null)" != Y ]; then
    note "could not turn zswap on"
    return 0
  fi
  local want file=/swapfile-vibestack free swap
  want=$(awk '/^MemTotal:/ { ram = $2 } /^SwapTotal:/ { swap = $2 } END { printf "%.0f\n", (ram - swap) * 1024 }' /proc/meminfo)
  free=$(df -Pk / | awk 'NR == 2 { printf "%.0f\n", $4 * 1024 }') || free=0
  # A bootstrap stopped before swapon leaves a file no swap uses; it is made again.
  if [ -e "$file" ] && ! grep -q "^$file " /proc/swaps && ! sudo -n swapon "$file" 2>/dev/null; then sudo -n rm -f "$file" || true; fi
  if [ "$want" -gt $(( 1024 * 1024 * 1024 )) ] && ! [ -e "$file" ] && [ "${free:-0}" -gt $(( want * 4 )) ]; then
    if sudo -n fallocate -l "$want" "$file" && sudo -n chmod 600 "$file" && sudo -n mkswap -q "$file" >/dev/null && sudo -n swapon "$file"; then
      grep -q "^$file " /etc/fstab || echo "$file none swap sw 0 0" | sudo -n tee -a /etc/fstab >/dev/null || note "could not keep the swap slots across boots"
    else
      sudo -n swapoff "$file" 2>/dev/null || true
      sudo -n rm -f "$file" || true
      note "could not add swap slots"
    fi
  fi
  swap=$(awk '/^SwapTotal:/ { print $2 }' /proc/meminfo)
  if [ "${swap:-0}" -gt 0 ]; then
    sudo -n systemctl set-property user.slice MemorySwapMax=infinity 2>/dev/null || note "could not let runs swap"
  else
    note "no swap slots for compressed overflow"
  fi
}

# -------------------------------------------------------------- toolchains
# toolchain_homes: an image may keep Rust's toolchains outside the home
# directory and find them through RUSTUP_HOME (/etc/environment). A tool that
# passes on only part of its environment drops it (turbo's strict env mode),
# and rustup then looks in ~/.rustup, finds no toolchain and runs no cargo.
# ~/.rustup links to the image's, unless it holds toolchains of its own; one
# without them (rustup writes a settings.toml there) is kept beside it.
toolchain_homes() {
  local image="${RUSTUP_HOME:-}" home="$HOME/.rustup"
  if [ -z "$image" ] && [ -r /etc/environment ]; then
    image="$(sed -n 's/^RUSTUP_HOME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' /etc/environment | tail -n 1)"
  fi
  if [ -z "$image" ] || ! [ -d "$image/toolchains" ] || [ "$image" = "$home" ] || [ -L "$home" ]; then return 0; fi
  if [ -n "$(ls -A "$home/toolchains" 2>/dev/null)" ]; then return 0; fi
  if [ -e "$home" ] && ! mv -T "$home" "$home.before-vibestack-$$" 2>/dev/null; then note "could not move $home aside"; return 0; fi
  ln -s "$image" "$home" || note "could not link $home to $image"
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
  memory_overflow
  toolchain_homes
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

