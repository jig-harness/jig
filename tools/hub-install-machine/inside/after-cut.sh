#!/usr/bin/env bash
# after-cut.sh <commit>: what the power cut left. Ends with 1 when it is not a
# copy that was begun and never finished.
set -euo pipefail
sudo ls -lA /opt/jig
sudo bash -c 'compgen -G "/opt/jig/.jig-copy-*" > /dev/null'
[[ ! -e /opt/jig/$1 ]]
[[ ! -e /etc/systemd/system/jig-hub.service ]]
