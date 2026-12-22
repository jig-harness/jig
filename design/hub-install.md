# Installing the hub on one machine with one command

**What problem this solves.** Jig comes in two steps: Jig in your session,
and Jig with a hub, which starts work by itself on one machine or many.
Step 2 on your own machine takes six manual stages today, from system
accounts and secret files to a hand-written `hub.json`, an enrollment with
fingerprints compared by eye and a unit file. The dashboard needs a trusted front, supplied today by Tailscale. A person
types one command, answers questions with defaults, supplies credentials, and
gets a running hub and an authenticated dashboard on the same machine.
Nothing is built yet. This design extends [plan items 49 and 64](plan.md) and
builds on the [installed hub procedure](../packages/hub/README.md#run-the-installed-hub).
The command's own output says Jig, the hub, the dashboard, this machine and
the agents; dispatcher, harness and front stay internal words of this text.

## The session

**What remains the person's before the command.** A Linux machine with
systemd and administrator rights through `sudo`; a signed standalone `jig`
release with the install command and its matching hub release folder;
`bubblewrap`, `git` and `gh` from the system's packages; the agent program
(Claude Code or Codex) installed where every account can run it; a GitHub
account with write access to the repository. No network product is needed.

**What the command checks before it changes anything.** Every check runs
without privileges; a failed one names the fix and stops. Linux with systemd
and an architecture the release lists. The release folder's signature
against the key `jig` was installed with, and each package digest against
the signed manifest. `bubblewrap` can isolate a process (on Ubuntu,
unprivileged user namespaces are allowed). `git`, `gh` and the agent program
sit at paths only root can change. For the proposed loopback listeners, ports 8450
(dashboard) and 8451
(machines) are free on loopback, the clock is synchronised, the disk has
room. An earlier install's record turns the run into a
[run again](#run-again-upgrade-repair-remove-more-machines); accounts
`jig-hub` or `jig-agents` that no install made stop it. GitHub's API
confirms that both tokens read the repository. The first real publish checks
write access under the repository's rules. The installer checks the agent's
sign-in under the new account before it enables work.

```text
$ jig hub install --release ./jig-hub-release
Jig with a hub, on this machine.
Checking this machine
  ok  Linux with systemd, x86_64
  ok  release 1.0.0, signed by the key Jig was installed with
  ok  bubblewrap can isolate agents; git, gh and claude found
  ok  ports 8450 and 8451 free, clock synchronised

Repository to work on [acme/app]:
Agents at a time [1]:
Agent model [claude-opus-5-5]:

GitHub access. Create two fine-grained tokens for acme/app at
https://github.com/settings/personal-access-tokens/new
  1. Reading:  Contents, Issues, Pull requests: Read-only
  2. Writing:  Contents, Issues, Pull requests: Read and write
Paste token 1 (hidden):
Paste token 2 (hidden):
  ok  both GitHub tokens read acme/app
The agents' sign-in. In another terminal run: claude setup-token
Paste the token it shows (hidden):

This will
  - create two system users: jig-hub, for the hub and its dashboard, and
    jig-agents, which runs the agents and alone holds their sign-ins
  - install release 1.0.0 in /opt/jig/1.0.0, readable by all, writable by root
  - keep the hub's data in /var/lib/jig-hub, the agents' in /var/lib/jig-agents
  - enroll this machine for acme/app, queue default, 1 slot, with owner duties
  - let you, alice, open the dashboard at http://localhost:8450
  - start three services that also start when the machine boots
Go ahead? [Y/n]
[sudo] password for alice:
  ok  system users
  ok  release installed and checked again
  ok  hub prepared, its key is sha256:3f9c…e1
  ok  hub started; waiting for new enrollments to open
  ok  acme/app is this hub's to work on
  ok  this machine joined; both its keys compared and approved
  ok  you may open the dashboard
  ok  the agent signed in and answered a test order

Jig is running.
  Dashboard     http://localhost:8450 on this machine
  Start work    sign in to the dashboard, open an issue, and choose Dispatch
  Changes       Jig polls on its own schedule: normally every 5 minutes for
                issues, every 90 seconds for its pull requests (5 minutes
                while waiting on review), and hourly for other pull requests.
  Check         jig hub status
```

The repository defaults to the current folder's GitHub `origin`, when present.
The model defaults to an installed agent's supported model and concurrency to
one agent. The Tailscale answer appears once its pull request
lands ([decision 5](#decisions-for-the-owner)). On a non-interactive terminal
the command refuses unless each answer comes as an option and each secret as a
file (`--read-token-file`, `--write-token-file`, `--agent-token-file`). A
Codex sign-in needs no paste: the command runs Codex's device sign-in as
`jig-agents`, which writes the sign-in into that account's directory.

**Secrets.** The command runs unprivileged until the plan is confirmed, then
starts a trusted setup helper through sudo. Verify staged bytes against the
trusted manifest before root runs them. Keep secrets off sudo's standard input
and logged terminal. Specify and test a private, peer-authenticated transfer
to the helper before implementing it. Open caller-supplied files as the caller,
check the open files, and install each secret atomically with its service owner
and mode 0600. Keep values out of the install record, arguments and journals.
Claude's `setup-token` displays the token in its own terminal.

## Today's six stages

| Today | Becomes | Why |
| --- | --- | --- |
| 1. Accounts and credentials: system users | **Done by the command**: `jig-hub` runs the hub and the dashboard; `jig-agents` runs the agents | The agents' account holds the machine's sign-ins and the forge's write token, so no other account can read them ([hosted-hub.md](hosted-hub.md#what-a-team-chooses)). |
| Signing key | **Done**: generated as Ed25519 into `/etc/jig-hub/secrets/` (0600, `jig-hub`); its fingerprint computed from the key | Made once; a run again never replaces it. |
| Front secret | **Done**: 48 random characters, readable by `jig-hub` only | The dashboard program runs as `jig-hub`, so nobody else needs it. |
| Webhook secret | **No longer needed** until webhooks are added | The hub stops demanding one (below). |
| GitHub read token for the hub | **Still the person's** to create; stored by the command | GitHub has no way for a program to mint a fine-grained token. |
| GitHub write token, `gh` sign-in | **Still the person's** to create; the command stores it for the agents' account, signs `gh` in with it on standard input and sets git's credential helper | Keep credentials in that account's private files. Use the write token for the publisher and scoped clone access. Give read-only commands only read access. |
| The agent's sign-in | **Still the person's**: one paste for Claude, a device sign-in for Codex | Only the provider can issue it. |
| 2. Build and install packages | **Done**: copied from the signed release; the agents' account gets its own `jig` installation from the same release | The release replaces the local build. |
| Digests, repository and owner IDs, instance ID | **Derived**: digests from the signed manifest, IDs from GitHub's API with token 1, the instance as `hub-` and eight random hex characters | Nobody copies a digest by hand; a copied instance name would hide a second hub ([ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)). |
| 3. State directory and `hub.json` | **Done**: `/var/lib/jig-hub` (0700); `hub.json` and the dashboard's settings written root-owned, readable by `jig-hub` | Generate and pin its approved digests from the verified release manifest. |
| 4. Provisioning | **Done**: `provision` as `jig-hub` | Optional Web Push and personal CLI tokens remain separate owner setup. |
| Source binding | **Done**: `bind-source … bind` once the hub serves | ADR-0035's default: the binding lives in the hub's store. |
| Viewer grant | **Done**: `allow` for the person who ran the command, with `work.read`, `work.operate`, `health.read` and `fleetScope: all` | Merging from the dashboard is granted later, on request. |
| 5. Dashboard behind Tailscale | **Done** for local access; Tailscale **done** when chosen | A new local mode identifies the person without a network product (below). |
| 6. Clones, `scope.json`, `host.json`, `publisher.json`, `agent.env` | **Done and derived** from the answers and the installation record | The person still provides repository-specific tools and dependencies. Install with no GitHub pickup label so dashboard dispatch needs no browser forge token. |
| Enrollment and its approval | **Decision 3**: ask for consent to the displayed repository, queue, slots and owner eligibility. Read the installer-started join privately and match its code, both fingerprints and terms against the trusted Hub request. Pin the Hub key from provisioning and check the returned enrollment against the approved terms. | Keep codes out of logs and arguments. Only the local, installer-started join can use this path. |
| Service units | **Done**: system units `jig-hub` and `jig-dashboard` with `User=jig-hub` and sandboxing; the agents' user unit with lingering for `jig-agents` | The agents' unit stays the [tested user unit](../packages/dispatcher/src/host/unit.ts). |

## What must change in the code

Paths are below `packages/hub/src/` unless they name another package.

| Change | Where today (on `main`) | Why |
| --- | --- | --- |
| The webhook listener becomes optional | `program/config.ts:213-218,257-263` requires and decodes it; `server/startup.ts:161-169` validates it; `program/ports.ts:24-46` reserves it. `server/routes.ts:185-191` builds the route table. | A private hub without webhooks opens no port for them. |
| `webhookSecretFiles` becomes optional for GitHub, as for Linear | `program/sources-config.ts:101`, `:113-124`, `:235`, `:248` (one or two files); `:553-557` checks the value's minimum length | No placeholder secret. |
| No delivery share of the hourly budget without webhooks | `program/github-source-budget.ts:32-36` reserves one whenever a secret is named | Return the delivery share to repository polling and retain the other reserves (`adapters/sources/github-budget.ts:13-25`). |
| No quarantine on the first start of a hub whose log was made in the same provisioning | `storage/recover.ts:823-845` records now + 360 000 ms when `quarantine_until` is 0; `storage/program.ts:64` writes the 0 | Admissions wait six minutes today. An exception requires durable proof of a never-served database and empty matching log under the recovery fence. [Decision 4](#decisions-for-the-owner). |
| The feed listener on a Unix socket | `program/config.ts` listeners, `server/startup.ts:54-70`, `program/ports.ts:24-46`; the dashboard program accepts only loopback HTTP, `packages/front/src/config.ts:52-66` | While the hub is down, another account could take a loopback port and receive the front secret ([front README](../packages/front/README.md)). Use a socket in a protected `/run/jig-hub` directory (0700), reserve it before fencing, and preserve the private readiness probe (`server/relay.ts:192-193`). |
| A local mode for the dashboard program | `packages/front/src/config.ts:20-28` has two Tailscale modes; `packages/front/src/front.ts:42-52` and `packages/front/src/tailscale.ts:26-27` are the only identity | Decision 6 selects browser authentication before the front asserts a viewer identity. Require exact Host, retain Origin and CSRF checks, and keep the front secret on the private feed socket. |
| Several dashboard origins | `server/relay.ts:164-171` and `server/auth.ts:269` know one `dashboardOrigin` | Local access and Tailscale at once. |
| Units for the hub and the dashboard | Only `packages/dispatcher/src/host/unit.ts:23-47` writes one | `unit` commands that print a sandboxed system unit. |
| A hub upgrade moves the pinned release manifest | `storage/program.ts:72-80` and `storage/connection.ts:277` refuse another `expectedManifestDigest` for the life of the database | Today a new release cannot start on the old database. |
| The installer | `packages/harness/src/verb-commands.ts:133-136,154-157` lists the harness installer and existing hub viewer verb | Add `install`, `status`, `repair`, `upgrade`, `uninstall` and `webhooks` under `jig hub`. |

**Waits that protect something and stay.** The quarantine after a restore or an
unproven handover (`storage/recover.ts:831-835`): hosts may hold leases the
restored copy does not know. The first scan for lapsed attempts six minutes
after every start (`program/lapses.ts:13`): a host asks at least every five
minutes, so finished work arrives before its attempt lapses. A join code's ten
minutes and five failures (`storage/joins.ts:33-34`); the five-minute work
lease (`storage/lease.ts:39`).

## Without webhooks

The hub polls for changes without webhooks (`intake/schedule.ts`).
The completion message and `jig hub status` give
the normal polling cadence (API holds, failures, or a long scan can delay a
pass): issues every 5 minutes (`LIST_MS`, newest 1,000 open issues; older ones
stay unknown until they change); managed pull requests every 90 seconds
(`PULL_MS`), or 5 minutes while waiting on review or a hold (`QUIET_POLL_MS`);
other open pull requests on hourly inventory scans (`SCAN_MS`, `readOpen`).

`jig hub webhooks add <public address>` adds them later, without a new
install: it makes the secret file, adds a loopback webhook listener to
`hub.json`, restarts the hub, and registers the webhook on each repository
through GitHub's API, with a token that may manage webhooks asked once at a
hidden prompt and not kept. Making the address reachable from GitHub is the
person's: a reverse proxy, a tunnel of their choice, or Tailscale Funnel.
Record the URL, event subscriptions and registration IDs and verify delivery.
Retry partial registrations by ID. Removal takes a fresh management credential,
deletes the recorded hooks at GitHub, and then removes local configuration.

## Run again, upgrade, repair, remove, more machines

One setup lock covers a root-owned record of intended and verified changes.
Write intent before each change and check actual state before a retry. Refuse
unmanaged files, accounts and edits. Retain the key and recovery log. For a new
install, enable work only after binding, grants and enrollment read back as
intended. Recover a committed join by its recorded identity or revoke it before
retry. Apply scope reductions and verify revocation before enabling new scope.

| Command | What it does | What it keeps |
| --- | --- | --- |
| `jig hub install`, again | No-op when nothing changed; reconciles changed answers (repository, concurrency, Tailscale) and renews an expiring 90-day grant or host key (within its 14-day rotation window) | Everything |
| `jig hub status` | Services, readiness, quarantine, machine grant, token and 90-day grant/key expiry (warns in the last 14 days), polling cadence | |
| `jig hub repair` | The checks of a run again against the record: modes, owners, units, the binding, the grant, then a restart. A lost database is sent to [back up and restore](../packages/hub/README.md#back-up-and-restore), never rebuilt silently | Key, log, data |
| `jig hub upgrade --release <folder>` | Verify a tested rollout transition and host compatibility. Back up, drain, verify the handover, and resume after readiness. Use the recovery procedure when the storage transition prevents a return. | Old release and backup |
| `jig hub uninstall` | Revokes the machine, removes services and release folders | Data, key, log, the accounts and the agents' unpublished work |
| `jig hub uninstall --purge` | After typing the repository's name: also the data, the accounts and the webhooks | Nothing; GitHub tokens are deleted by the person at GitHub |

More machines: the hub's listener for machines is then reached over HTTPS,
as for any remote host. `jig machine install --hub <address> --fingerprint
<sha256>` does stage 6 alone on the new machine; `jig hub approve` shows the
person both fingerprints to compare, since there they are the only channel.
Moving the hub itself is a backup and restore under the same instance.

## Which systems

Linux with systemd first: the agents' isolation needs `bubblewrap`. macOS
needs its own managed-agent isolation and `launchd` daemons under separate
accounts. Qualify the chosen local browser authentication there too.

## Testing on a clean machine

Each GitHub-hosted Linux runner is a fresh virtual machine with systemd and
passwordless `sudo`. A new job builds a signed test release with a test key,
starts the [loopback forge](../tools/packages/first-run-forge.ts) and the
first-run test's scripted agent, and runs `jig hub install` with every answer
as an option and every secret as a file (the forge's address is an option,
which GitHub Enterprise Server needs too). In a browser with no forge token,
dispatch an issue and require one draft pull request. Test a different OS user, a
foreign page, a host-network container and the managed sandbox against both
IP families, the machine port and the feed socket. Check files, logs including
sudo I/O logs, arguments and unit environments for secret exposure. Kill setup
at each step, including after approval, then retry and test grant/key renewal.

## Build order

The smallest set that gives a working install, each one pull request:

1. **Webhooks optional** (S). Done when a hub with no webhook listener and
   no secret starts, polls, and gives polling the whole budget.
2. **First-start admission** (M, only if decision 4 approves an exception).
   Test first fenced start, restart, restore and unproven handover. Otherwise
   the installer reports quarantine and waits for admission, beyond readiness.
3. **Feed on a Unix socket** (M). Hub listener and the dashboard program's
   `hubUrl`. Test startup, restart and refusal when the socket is unavailable.
   Update the front README's warning for installations still using the loopback port.
4. **Local dashboard authentication** (M, after 3 and decision 6). Prove the
   local browser access and refusals before wiring it into setup.
5. **Service units and machine listener** (M, after decisions 1 and 3).
   Run the service boundary in CI. Restrict which local clients can connect
   on 8451 before opening enrollment. Change the dispatcher to load the
   agent token from a private file for its intended child only (`host/unit.ts:33`).
6. **Signed hub release folder** (M). Bundle the hub, app, front, dispatcher,
   harness, plugin and Bun. Verify platform, signatures and each artifact in CI.
7. **Unprivileged install and status CLI** (M, after 6). Accept `--release`,
   verify against the trust key of the installed launcher, and test preflight.
8. **Privileged provisioning** (M, after 3, 5 and 7). Verify the privileged
   helper's trust path and secret channel. Test service setup and killed runs.
9. **Enrollment and activation** (M, after 1, 4, 8 and decision 3). Verify
   binding and enrollment, activate services, and pass clean-machine CI.

Later, one line each:

- `jig hub uninstall` with `--purge` (S), then `jig hub repair` (S).
- Upgrade: the manifest move in the hub (M), then `jig hub upgrade` (M).
- Several dashboard origins and the Tailscale answer (M).
- `jig hub webhooks add` and `remove` (M).
- Unattended daily timer to renew the person's grant and 90-day host key (S).
- `jig machine install` for a second machine (M).
- A Linear source among the answers (S).
- macOS (L, after the agents' isolation there).

## Decisions for the owner

1. **Service isolation.** Keep sudo and separate accounts. Retain the
   ADR-0016 container boundary until equivalent systemd confinement is
   demonstrated and approved. A container adds packaging and runtime work.
2. **GitHub authority.** Use two scoped tokens. One shared write token saves
   a renewal and widens the hub's authority beyond its read role.
3. **Local enrollment.** Automate only a private, installer-started join
   with explicit consent to scope and owner eligibility, both keys verified
   and recovery defined. Manual approval keeps an independent human check
   and requires a separate step. Keep that check for remote machines.
4. **First-start admission.** Keep the six minutes until never-served
   provenance is proven under the fence. Keeping it delays first enrollment
   and browser sessions. An exception adds recovery code and tests.
5. **First release reach.** Local access first once authenticated. Bundling
   Tailscale adds multi-origin and Serve integration and brings phone access
   at launch.
6. **Local browser authentication.** Use a separate authenticated browser
   session bootstrapped by the installing user. It adds a sign-in. A socket
   records its creator's user ID. Browser pages and forwarded connections can
   share that identity. Authenticate the listener before sending credentials.

## Where a decision record would be needed

Record decisions 1 and 3 in
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
and update [enrollment](hub-interfaces.md#registering-a-dispatcher).
If decision 4 changes the wait, update
[opening recovered storage](../packages/hub/README.md#opening-recovered-storage).
Decision 6 needs an ADR defining the local front's identity and browser
session, including how the installer authenticates the listener.

## Left out

A hub reachable from the internet by default; a GitHub App, which stays the
way for webhooks across many repositories; a release date. Releases are paused, and
v0.442.6 of the old line stays the published release.
