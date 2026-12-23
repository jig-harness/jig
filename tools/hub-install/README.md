# Build and install hub programs from a clone

Run this from a trusted Jig checkout on Linux as the person who owns the
checkout. It needs the repository's Bun version at a root-owned path, Git, `cp --reflink=auto`, `flock`, and
`sudo`. Install the dependencies for the checked-out commit first.

```sh
bun install --frozen-lockfile
mkdir -p -m 700 "$HOME/.jig-hub-install"
bun --no-env-file tools/hub-install/main.ts --key "$HOME/.jig-hub-install/release.key"
```

The installer builds from a fresh copy of the checkout's committed source.
The signing key lives in a dedicated private directory outside the clone.
The installer creates the Ed25519 key on first use and reuses it on later
runs. Keep it private and retain it with the machine's installation state.

The final copy uses `sudo` and places the programs in the root-owned
`/opt/jig/<commit>` directory by renaming a complete staging directory. This
directory holds the hub, front, dispatcher, dashboard app, plugin package,
and signed standalone `jig` release. Use `harness/release.pub` from that
directory as the `--trust-key` for `jig install` and `harness/` as
`--release`. The plugin root is `plugin-package/plugin`.

Run the same command after an interruption. It clears unfinished staging
directories, keeps a completed installation of the same commit, and
refuses to replace an installation from a different commit. This step
leaves service setup and hub provisioning to the caller.
