#!/usr/bin/env bash
# Prints the sum, owner and mode of every settings and unit file of the
# installation. Ends with another code than 0 when one is missing, when a
# service does not run or would not start with the machine, when the dashboard
# has no route, when the agents have no clone, or when a half-done copy is
# still there.
set -euo pipefail
# shellcheck disable=SC2016 # the inner shell expands these
sudo bash -euo pipefail -c '
  agents=/var/lib/jig-agents
  find /etc/jig /etc/systemd/system /etc/tmpfiles.d "$agents/host.json" \
    "$agents/.jig/harness/installation.json" \
    "$agents/.jig/dispatcher/publisher.json" \
    -type f \( -path "/etc/jig/*" -o -name "jig-*" -o -path "$agents/*" \) \
    ! -name jig-walk-forge.service -print0 |
    sort -z |
    while IFS= read -r -d "" file; do
      echo "$(sha256sum < "$file" | cut -c 1-64) $(stat -c "%a %U:%G" "$file") $file"
    done'
if compgen -G "/opt/jig/.jig-copy-*" > /dev/null; then
  echo "a half-done copy is still there" >&2
  exit 1
fi
for unit in jig-hub.service jig-front.service; do
  systemctl is-active --quiet "$unit" ||
    { echo "$unit does not run" >&2; exit 1; }
  # Its exit code is 0 for a unit that is only "static", too.
  [[ $(systemctl is-enabled "$unit" || true) == enabled ]] ||
    { echo "$unit does not start with the machine" >&2; exit 1; }
done
tailscale serve status --json |
  grep -F '"unix:/run/jig-hub/front.sock"' > /dev/null ||
  { echo "the dashboard has no route in Tailscale Serve" >&2; exit 1; }
# Asked as the agents' account: a clone that it can't read is none for it.
sudo -u jig-agents git -C /var/lib/jig-agents/clones/app \
  rev-parse --verify --quiet HEAD > /dev/null ||
  { echo "the agents have no clone of acme/app" >&2; exit 1; }
