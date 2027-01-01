#!/usr/bin/env bash
# isolation-proof.sh <commit>: the installed Hub, its front and the agents'
# account stay apart while the Hub runs, stops and starts. This is the test of
# tools/packages/hub-install-hub.test.ts that only a machine like this can run.
# One test is named: the file's other tests would pass without it.
set -euo pipefail
cd "$HOME/jig"
sudo env JIG_HUB_INSTALL_TEST=1 JIG_HUB_INSTALL_DIR="/opt/jig/$1" \
  /usr/bin/bun test ./tools/packages/hub-install-hub.test.ts \
  --test-name-pattern "^installed hub and front stay isolated from jig-agents" 2>&1
