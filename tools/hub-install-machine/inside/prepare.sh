#!/usr/bin/env bash
# prepare.sh <commit>: turns a clean Ubuntu into the machine that the
# installer's guide asks for. Runs once, as the person, with sudo.
set -euo pipefail
commit=$1
here=$(cd "$(dirname "$0")" && pwd)
# 2 means "done, with a warning", such as a mirror that had to be tried twice.
cloud-init status --wait > /dev/null || [[ $? -eq 2 ]]

echo "-- the programs that the guide asks for"
# This script's own Bun, at a path that root owns and every account can run.
sudo install -m 755 "$HOME/bun" /usr/bin/bun
rm "$HOME/bun"
sudo install -m 755 "$here/stand-ins/claude" /usr/bin/claude
sudo install -m 755 "$here/stand-ins/gh" /usr/bin/gh
sudo install -m 755 "$here/stand-ins/tailscale" /usr/bin/tailscale

echo "-- the clone, as the guide says"
git clone --quiet "file://$HOME/jig.git" "$HOME/jig"
cd "$HOME/jig"
[[ $(git rev-parse HEAD) == "$commit" ]]
bun install --frozen-lockfile
bun run generate
[[ -z $(git status --porcelain) ]]

echo "-- bubblewrap's profile, with the guide's own commands"
# An empty block would mean that the guide has changed, and is no success.
awk '/^sudo apt-get update$/ { on = 1 } on && /^```$/ { exit } on' \
  tools/hub-install/README.md > "$HOME/profile.sh"
grep -q apparmor_parser "$HOME/profile.sh"
bash -e "$HOME/profile.sh"

echo "-- a loopback forge in the place of GitHub"
# The certificate is made here and trusted only here.
sudo mkdir -p /etc/jig-walk /usr/local/lib/jig-walk /srv/forge/acme
sudo openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 365 \
  -subj /CN=api.github.com \
  -addext subjectAltName=DNS:api.github.com,DNS:github.com \
  -keyout /etc/jig-walk/forge.key -out /etc/jig-walk/forge.crt 2> /dev/null
sudo cp /etc/jig-walk/forge.crt /usr/local/share/ca-certificates/jig-walk.crt
sudo update-ca-certificates > /dev/null
echo "127.0.0.1 api.github.com github.com" | sudo tee -a /etc/hosts > /dev/null
app=$HOME/app
git init --quiet --initial-branch main "$app"
echo node_modules/ > "$app/.gitignore"
git -C "$app" add .
git -C "$app" -c user.name=Fixture -c user.email=fixture@example.invalid \
  commit --quiet -m "chore: begin"
git clone --quiet --bare "$app" "$HOME/app.git"
git -C "$HOME/app.git" update-server-info
sudo cp -r "$HOME/app.git" /srv/forge/acme/app.git
sudo cp "$here/forge.ts" /usr/local/lib/jig-walk/forge.ts
sudo cp "$here/forge.service" /etc/systemd/system/jig-walk-forge.service
sudo systemctl enable --quiet --now jig-walk-forge.service
curl --fail --silent --show-error --retry 10 --retry-connrefused \
  https://api.github.com/user
echo

echo "-- made-up tokens, as the files that the installer is given"
mkdir -m 700 "$HOME/.jig-hub-install"
for role in hub dispatcher publisher agent; do
  (umask 077 && echo "fixture-$role-token" > "$HOME/.jig-hub-install/$role.fixture")
done
sync
