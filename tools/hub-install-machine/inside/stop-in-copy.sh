#!/usr/bin/env bash
# stop-in-copy.sh <commit>: starts the installer and holds it still in the
# middle of the protected copy to /opt/jig, for the power cut that follows.
# Ends with 1 when the copy was never seen half done.
set -euo pipefail
unit=jig-walk-install.service
sudo systemd-run --quiet --unit "$unit" --uid "$(id -u)" --gid "$(id -g)" \
  --setenv "HOME=$HOME" --setenv "USER=$USER" \
  --property StandardOutput=file:/tmp/half.log \
  --property StandardError=file:/tmp/half.log \
  /bin/bash "$HOME/inside/install.sh"
# shellcheck disable=SC2016 # the inner shell expands these
sudo bash -euo pipefail -c '
  commit=$1 unit=$2
  hold=/sys/fs/cgroup/system.slice/$unit/cgroup.freeze
  for ((i = 0; i < 60000; i++)); do
    [[ -e $hold ]] || break
    if compgen -G "/opt/jig/.jig-copy-*/*" > /dev/null; then
      # The installer and everything it started, in one step.
      echo 1 > "$hold"
      sleep 1
      [[ ! -e /opt/jig/$commit ]] || { echo "the copy was already complete"; exit 1; }
      du -sh /opt/jig/.jig-copy-*
      # What is half done is on the disk before the power goes.
      sync
      echo "held in the middle of the copy"
      exit 0
    fi
    sleep 0.01
  done
  echo "the installer ended before its protected copy:"
  cat /tmp/half.log
  exit 1' half "$1" "$unit"
