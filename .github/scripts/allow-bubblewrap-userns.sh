#!/usr/bin/env bash
# Installs bubblewrap and lets it make user namespaces, which Ubuntu's
# AppArmor refuses to unprivileged programs. Its executable alone gets a
# profile that allows them: Ubuntu's own where the image ships it, and one
# of ours where it does not. Only a job whose tests start a confined program
# runs this.
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends bubblewrap
profile=/etc/apparmor.d/bwrap-userns-restrict
if [[ ! -e "$profile" ]]; then
  profile=/etc/apparmor.d/jig-bwrap
  sudo tee "$profile" > /dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile jig-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
fi
sudo apparmor_parser -r "$profile"
