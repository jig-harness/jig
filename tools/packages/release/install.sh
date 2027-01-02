#!/usr/bin/env bash
# Installs jig, on Linux and on macOS.
#
#   --channel stable|latest   the channel to follow; stable when left out
#   --release NUMBER          that release, not the newest one
#   --from FOLDER             a release that somebody carried here; only Bun is
#                             downloaded, when none here is new enough
#   --yes                     agree to change what is here already
#
# It downloads the release, checks its signed list by the two keys below and
# every file by that list, and only then starts the jig that it downloaded.
# JIG_HOME moves ~/.jig.
#
# Everything stands in functions, and the last line starts them: a download of
# this script that stops halfway does nothing. It runs with bash 3.2.
set -euo pipefail

# The public halves of the two keys that Jig's releases are trusted by.
MAIN_KEY='@MAIN_KEY@'
SPARE_KEY='@SPARE_KEY@'
# Bun, which runs the check below and then the jig command: as its makers
# publish it on npm, by the digest of each file.
PINNED_BUN='@BUN_VERSION@'

bun_digest() {
  case "$1" in
    linux-x64) echo '@BUN_linux-x64@' ;;
    linux-arm64) echo '@BUN_linux-arm64@' ;;
    darwin-x64) echo '@BUN_darwin-x64@' ;;
    darwin-arm64) echo '@BUN_darwin-arm64@' ;;
  esac
}

stop() {
  printf 'jig: %s. Nothing was installed\n' "$1" >&2
  exit "${2:-1}"
}

platform() {
  case "$(uname -s)/$(uname -m)" in
    Linux/x86_64) echo linux-x64 ;;
    Linux/aarch64 | Linux/arm64) echo linux-arm64 ;;
    Darwin/arm64) echo darwin-arm64 ;;
    Darwin/x86_64)
      # A shell that Rosetta translates runs on an arm64 Mac all the same.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        echo darwin-arm64
      else
        echo darwin-x64
      fi
      ;;
    *) return 1 ;;
  esac
}

# Whether the folder $1 is there or can be made, and written to.
can_write() {
  local at=$1
  while [ ! -e "$at" ]; do
    at=${at%/*}
    [ -n "$at" ] || at=/
  done
  [ -d "$at" ] && [ -w "$at" ] && [ -x "$at" ]
}

digest_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum <"$1"
  else
    shasum -a 256 <"$1"
  fi | cut -c 1-64
}

# Whether the version $1 is $2 or newer, both as three numbers.
is_from() {
  local IFS=.-+ have want i
  # shellcheck disable=SC2206
  have=($1) want=($2)
  for i in 0 1 2; do
    case "${have[$i]:-}" in '' | *[!0-9]*) return 1 ;; esac
    if [ "${have[$i]}" -ne "${want[$i]}" ]; then
      [ "${have[$i]}" -gt "${want[$i]}" ]
      return
    fi
  done
}

# The Bun on this machine, as the program itself and not a version manager's
# shim, when it is as new as the one Jig tests with.
bun_here() {
  local found path
  found=$(command -v bun) || return 1
  # shellcheck disable=SC2016
  path=$(cd "$work" && "$found" --no-env-file -e 'console.log(process.execPath)' 2>/dev/null </dev/null) || return 1
  [ -x "$path" ] && is_from "$("$path" --version 2>/dev/null </dev/null)" "$PINNED_BUN" || return 1
  printf '%s\n' "$path"
}

# Downloads the pinned Bun to $work/bun.
bring_bun() {
  local target file="$work/bun.tgz"
  target=${1/arm64/aarch64}
  command -v curl >/dev/null 2>&1 || stop "curl is needed to download Bun"
  printf 'jig: downloading Bun %s\n' "$PINNED_BUN" >&2
  # Without --location: no answer may send this to another host.
  curl --proto '=https' --fail --silent --show-error \
    --connect-timeout 30 --max-time 1200 --output "$file" \
    "https://registry.npmjs.org/@oven/bun-$target/-/bun-$target-$PINNED_BUN.tgz" ||
    stop "Bun could not be downloaded"
  [ "$(digest_of "$file")" = "$(bun_digest "$1")" ] ||
    stop "the download of Bun is not the file that this script names" 4
  tar -xzf "$file" -C "$work" package/bin/bun || stop "Bun could not be unpacked"
  mv "$work/package/bin/bun" "$work/bun"
  chmod 755 "$work/bun"
  "$work/bun" --version >/dev/null 2>&1 </dev/null || stop "the downloaded Bun does not run on this machine"
}

write_program() {
  cat <<'JIG_PROGRAM'
@PROGRAM@
JIG_PROGRAM
}

main() {
  local channel=stable release='' from='' agreed='' here bun given code=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --channel | --release | --from)
        [ $# -ge 2 ] && [ -n "$2" ] || stop "$1 needs a value" 2
        case "$1" in
          --channel) channel=$2 ;;
          --release) release=$2 ;;
          *) from=$(cd "$2" 2>/dev/null && pwd -P) || stop "$2 is no folder" 2 ;;
        esac
        shift
        ;;
      --yes) agreed=1 ;;
      *) stop "$1 is not known here; the options are --channel stable|latest, --release NUMBER, --from FOLDER and --yes" 2 ;;
    esac
    shift
  done
  case "$channel" in stable | latest) ;; *) stop "--channel is stable or latest" 2 ;; esac
  case "$release" in *[!0-9]* | 0*) stop "--release is a release number" 2 ;; esac
  # Each key has 60 characters. What stands here before the first publication has not.
  if [ ${#MAIN_KEY} -ne 60 ] || [ ${#SPARE_KEY} -ne 60 ]; then
    stop "Jig has published no release yet, so this script holds no key to trust one by" 4
  fi
  # Bun would take another home from the system's list of accounts.
  case "${HOME:-}" in /*) ;; *) stop "HOME is not set to an absolute path" 2 ;; esac
  here=$(platform) || stop "jig runs on Linux and macOS, on x64 and arm64"
  command -v git >/dev/null 2>&1 || stop "jig needs git; install it first"
  local home=${JIG_HOME:-$HOME/.jig}
  case "$home" in /*) ;; *) stop "JIG_HOME is not an absolute path" 2 ;; esac
  if [ -e "$home/harness/installation.json" ]; then
    stop "jig is installed in $home already. jig upgrade brings a newer release" 2
  fi
  local folder
  for folder in "$home" "$HOME/.local/bin" "$HOME/.local/state/jig"; do
    can_write "$folder" || stop "$folder cannot be written here"
  done
  # These change which code Bun runs. What begins with BUN_INSTALL only says where things go.
  local name
  for name in ${!BUN_@}; do
    case "$name" in BUN_INSTALL | BUN_INSTALL_*) ;; *) unset "$name" ;; esac
  done
  unset NODE_OPTIONS NODE_PATH
  work=$(mktemp -d "${TMPDIR:-/tmp}/jig-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  if bun=$(bun_here); then
    given=--bun
  else
    bring_bun "$here"
    bun=$work/bun given=--new-bun
  fi
  write_program >"$work/program.js"
  # From a folder of its own: Bun reads settings from the folder it starts in.
  cd "$work"
  set -- --main-key "$MAIN_KEY" --spare-key "$SPARE_KEY" --channel "$channel" "$given" "$bun"
  [ -z "$release" ] || set -- "$@" --release "$release"
  [ -z "$from" ] || set -- "$@" --from "$from"
  [ -z "$agreed" ] || set -- "$@" --yes
  "$bun" --no-env-file --no-install "$work/program.js" "$@" </dev/null || code=$?
  exit "$code"
}

# In braces, so that half of this line starts nothing either.
{ main "$@"; exit; }
