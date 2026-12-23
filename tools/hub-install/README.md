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

## Owner's chores on an installed single-machine host

A fresh install joins without `--owner-eligible`. Owner's chores — pull-request
state labels, notices and board updates — stay off until the installing person
enables them with the repeatable `owner-chores` command:

```sh
bun --no-env-file tools/hub-install/owner-chores.ts enable \
  --installed /opt/jig/<commit> \
  --host-config /var/lib/jig-agents/.jig/dispatcher/host.json
```

The command reads the installed host's enrollment and clones from `host.json`,
checks the publisher token rights each opted-in repository needs, and grants
`--owner-eligible` through the Hub's administration socket. It records the
opt-in in `/etc/jig/owner-chores.json` (the `etcDir` of the install layout). A
later renewal must repeat `--owner-eligible`: run
`bun --no-env-file tools/hub-install/owner-chores.ts renew` with the same
options during the 90-day grant renewal. `disable` removes
`--owner-eligible` and records the opt-out; `status` shows the grant beside the
recorded opt-in. `--publisher` names another `publisher.json`; `--host` names
the host when the Hub has several.

Before changing the grant, `enable` checks each repository that opts into a
chore against the publisher token in `publisher.json`. It reads the token's
`.permissions` record (written beside a token renewed by the GitHub App) or
the OAuth scopes GitHub reports for a classic token. A missing or unreadable
record refuses the enable before the grant changes; the required rights are:

| Chore | `.config/jig.yaml` opt-in | Publisher token rights |
| --- | --- | --- |
| Pull-request state labels | `dispatch.labels.enabled: true` | Issues: write, Pull requests: write |
| Notices | `dispatch.notices_branch: <branch>` | Issues: write, Pull requests: write, Contents: write |
| Board updates | `issue_tracker.states` with the workflow states needed; GitHub Projects boards also set `issue_tracker.github.states_from: project` and `issue_tracker.github.project` | GitHub Projects: write (project scope, or organization/user Projects write), or the tracker's write credential for Linear/Jira |

A repository whose `.config/jig.yaml` opts into no chore acquires no owner
lease, even after the host is enabled. The host loop acquires an owner lease
at startup for each repository that opts into one.
