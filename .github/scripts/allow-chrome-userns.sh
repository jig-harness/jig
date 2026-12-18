#!/usr/bin/env bash
# Ubuntu's AppArmor refuses unprivileged user namespaces, which Chrome's
# sandbox needs. The design-brief renderer keeps the sandbox on because it
# renders untrusted bundles, so the runner gives Chrome's binary alone a
# profile that allows them, as Chromium's AppArmor guide describes, rather
# than lifting the restriction for every process. Exactly one profile may
# attach to the executable: two that match it equally deny its execution.
# So Ubuntu's shipped `chrome` profile is loaded and used when the image has
# it, and a profile of our own is added only when it does not. Only a job
# that launches a browser runs this.
set -euo pipefail
shipped=/etc/apparmor.d/chrome
if [[ -e "$shipped" ]]; then
  if ! sudo grep -Eq '^[[:space:]]*userns,' "$shipped"; then
    echo "::error::$shipped attaches Chrome but does not allow user namespaces"
    exit 1
  fi
  sudo apparmor_parser -r "$shipped"
  exit 0
fi
sudo tee /etc/apparmor.d/jig-chrome > /dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile jig-chrome /opt/google/chrome/chrome flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/jig-chrome
