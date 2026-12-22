#!/usr/bin/env bash
# Installs system packages from the runner's Ubuntu sources alone, so that a
# failure at an unrelated repository on the runner does not block a job.
set -euo pipefail
ubuntu_sources=(-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources
  -o Dir::Etc::sourceparts=-)
sudo apt-get "${ubuntu_sources[@]}" update -qq
sudo apt-get "${ubuntu_sources[@]}" install -y -qq --no-install-recommends "$@"
