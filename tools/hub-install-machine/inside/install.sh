#!/usr/bin/env bash
# The whole installer, from the clone, as its guide says. Without a terminal,
# so every answer comes from an option. Ends with the installer's own code, and
# where that is not 0, with what the two services said: the reason is often there.
set -euo pipefail
cd "$HOME/jig"
keys=$HOME/.jig-hub-install
code=0
bun --no-env-file tools/hub-install/main.ts \
  --key "$keys/release.key" \
  --repository acme/app \
  --hub-token-file "$keys/hub.fixture" \
  --dispatcher-token-file "$keys/dispatcher.fixture" \
  --publish-token-file "$keys/publisher.fixture" \
  --agent claude \
  --agent-token-file "$keys/agent.fixture" < /dev/null || code=$?
[[ $code -eq 0 ]] ||
  sudo journalctl --no-pager --output cat --lines 20 \
    --unit jig-hub.service --unit jig-front.service || true
exit "$code"
