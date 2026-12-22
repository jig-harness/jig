# Installing the hub on one machine with one command

**What problem this solves.** Jig comes in two steps: Jig in your session,
and Jig with a hub, which starts work by itself on one machine or many.
Step 2 on your own machine takes six manual stages today, from system
accounts and secret files to a hand-written `hub.json`, an enrollment with
fingerprints compared by eye and a unit file; the dashboard also needs
Tailscale. With this built, a person types one command, answers four
questions that each have a default, pastes three secrets at hidden prompts,
and gets a running hub and a dashboard in a browser on the same machine.
Nothing is built yet. This design extends [plan items 49 and 64](plan.md) and
builds on the [installed hub procedure](../packages/hub/README.md#run-the-installed-hub).
The command's own output says Jig, the hub, the dashboard, this machine and
the agents; dispatcher, harness and front stay internal words of this text.

## The session

**What remains the person's before the command.** A Linux machine with
systemd and administrator rights through `sudo`; `jig` installed (step 1);
`bubblewrap`, `git` and `gh` from the system's packages; the agent program
(Claude Code or Codex) installed where every account can run it; a GitHub
account with write access to the repository. No network product is needed.

**What the command checks before it changes anything.** Every check runs
without privileges; a failed one names the fix and stops. Linux with systemd
and an architecture the release lists. The release folder's signature
against the key `jig` was installed with, and each package digest against
the signed manifest. `bubblewrap` can isolate a process (on Ubuntu,
unprivileged user namespaces are allowed). `git`, `gh` and the agent program
sit at paths only root can change. Ports 8450 (dashboard) and 8451
(machines) are free on loopback, the clock is synchronised, the disk has
room. An earlier install's record turns the run into a
[run again](#run-again-upgrade-repair-remove-more-machines); accounts
`jig-hub` or `jig-agents` that no install made stop it. GitHub's API
confirms that both tokens read the repository and the second can push a
branch and open a pull request. The agent's sign-in has the right form; it
is tried for real once the agents' account exists, before the hub starts.

```text
$ jig hub install
Jig with a hub, on this machine.
Checking this machine
  ok  Linux with systemd, x86_64
  ok  release 1.0.0, signed by the key Jig was installed with
  ok  bubblewrap can isolate agents; git, gh and claude found
  ok  ports 8450 and 8451 free, clock synchronised

Repository to work on [acme/app]:
Agents at a time [1]:
Agent model [claude-opus-5-5]:
Open the dashboard from [1] this machine only  [2] also Tailscale  [1]:

GitHub access. Create two fine-grained tokens for acme/app at
https://github.com/settings/personal-access-tokens/new
  1. Reading:  Contents, Issues, Pull requests: Read-only
  2. Writing:  Contents, Issues, Pull requests: Read and write
Paste token 1 (hidden):
Paste token 2 (hidden):
  ok  token 1 reads acme/app; token 2 can open pull requests there
The agents' sign-in. In another terminal run: claude setup-token
Paste the token it shows (hidden):

This will
  - create two system users: jig-hub, for the hub and its dashboard, and
    jig-agents, which runs the agents and alone holds their sign-ins
  - install release 1.0.0 in /opt/jig/1.0.0, readable by all, writable by root
  - keep the hub's data in /var/lib/jig-hub, the agents' in /var/lib/jig-agents
  - let this machine work on acme/app, 1 agent at a time
  - let you, alice, open the dashboard at http://localhost:8450
  - start three services that also start when the machine boots
Go ahead? [Y/n]
[sudo] password for alice:
  ok  system users
  ok  release installed and checked again
  ok  hub prepared, its key is sha256:3f9c…e1
  ok  hub started
  ok  acme/app is this hub's to work on
  ok  this machine joined; both its keys compared and approved
  ok  you may open the dashboard
  ok  the agent signed in and answered a test order

Jig is running.
  Dashboard     http://localhost:8450 on this machine
                from another computer: ssh -L 8450:localhost:8450 <this machine>
  Start work    open an issue in the dashboard and choose Start
  Changes       Jig polls on its own schedule: normally every 5 minutes for
                issues, every 90 seconds for its pull requests (5 minutes
                while waiting on review), and hourly for other pull requests.
                To hear of them within seconds: jig hub webhooks add <address>
  Check         jig hub status
```

The defaults are derived, never invented: the repository from the current
folder's `origin` on GitHub, the model from the agent programs found, one
agent, and local access. The Tailscale answer appears once its pull request
lands ([decision 5](#decisions-for-the-owner)). On a non-interactive terminal
the command refuses unless each answer comes as an option and each secret as a
file (`--read-token-file`, `--write-token-file`, `--agent-token-file`). A
Codex sign-in needs no paste: the command runs Codex's device sign-in as
`jig-agents`, which writes the sign-in into that account's directory.

**Secrets.** The command runs unprivileged until the plan is confirmed, then
asks for the password once and hands the plan to the verified release's setup
program, copied first into a root-owned folder; the secrets go on its
standard input. No secret is in an argument, a unit's environment, a log
line or the install record. Claude's `setup-token` shows its token on its
own screen; the command never does.

## Today's six stages

| Today | Becomes | Why |
| --- | --- | --- |
| 1. Accounts and credentials: system users | **Done by the command**: `jig-hub` runs the hub and the dashboard; `jig-agents` runs the agents | The agents' account holds the machine's sign-ins and the forge's write token, so no other account can read them ([hosted-hub.md](hosted-hub.md#what-a-team-chooses)). |
| Signing key | **Done**: generated as Ed25519 into `/etc/jig-hub/secrets/` (0600, `jig-hub`); its fingerprint computed from the key | Made once; a run again never replaces it. |
| Front secret | **Done**: 48 random characters, readable by `jig-hub` only | The dashboard program runs as `jig-hub`, so nobody else needs it. |
| Webhook secret | **No longer needed** until webhooks are added | The hub stops demanding one (below). |
| GitHub read token for the hub | **Still the person's** to create; stored by the command | GitHub has no way for a program to mint a fine-grained token. |
| GitHub write token, `gh` sign-in | **Still the person's** to create; the command stores it for the agents' account, signs `gh` in with it on standard input and sets git's credential helper | One token serves the publisher, `gh` and the clone. |
| The agent's sign-in | **Still the person's**: one paste for Claude, a device sign-in for Codex | Only the provider can issue it. |
| 2. Build and install packages | **Done**: copied from the signed release; the agents' account gets its own `jig` installation from the same release | The release replaces the local build. |
| Digests, repository and owner IDs, instance ID | **Derived**: digests from the signed manifest, IDs from GitHub's API with token 1, the instance as `hub-` and eight random hex characters | Nobody copies a digest by hand; a copied instance name would hide a second hub ([ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)). |
| 3. State directory and `hub.json` | **Done**: `/var/lib/jig-hub` (0700); `hub.json` and the dashboard's settings written root-owned, readable by `jig-hub` | The configuration stays the source of approval until signed manifests reach the hub. |
| 4. Provisioning, Web Push keys | **Done**: `provision` and `push-init` as `jig-hub` | Both are already safe to repeat. |
| Source binding | **Done**: `bind-source … bind` once the hub serves | ADR-0035's default: the binding lives in the hub's store. |
| Viewer grant | **Done**: `allow` for the person who ran the command, with `work.read`, `work.operate`, `work.dispatch`, `health.read` and `fleetScope: all` | Merging from the dashboard is granted later, on request. |
| 5. Dashboard behind Tailscale | **Done** for local access; Tailscale **done** when chosen | A new local mode identifies the person without a network product (below). |
| 6. Clones, `scope.json`, `host.json`, `publisher.json`, `agent.env` | **Done and derived** from the answers and the installation record | |
| Enrollment and its approval | **Done**: the command starts the join as `jig-agents`, reads both host fingerprints from the join's own output, finds the same join in `joins` and approves it with `--owner-eligible`; the hub's fingerprint comes from the key the command made | The person's "Go ahead" approves the access; the comparison stays, made by a program that reads both sides. [Decision 3](#decisions-for-the-owner). |
| Service units | **Done**: system units `jig-hub` and `jig-dashboard` with `User=jig-hub` and sandboxing; the agents' user unit with lingering for `jig-agents` | The agents' unit stays the [tested user unit](../packages/dispatcher/src/host/unit.ts). |

## What must change in the code

Paths are below `packages/hub/src/` unless they name another package.

| Change | Where today (on `main`) | Why |
| --- | --- | --- |
| The webhook listener becomes optional | `program/config.ts:213-218` demands it in every mode; `server/startup.ts:161-165` always binds it; `server/routes.ts:185-191` always mounts the routes | A private hub without webhooks opens no port for them. |
| `webhookSecretFiles` becomes optional for GitHub, as for Linear | `program/sources-config.ts:101`, `:113-124`, `:235`, `:248` (one or two files, 16 characters) | No placeholder secret. |
| No delivery share of the hourly budget without webhooks | `program/github-source-budget.ts:32-36` reserves one whenever a secret is named | Polling then gets the whole budget. |
| No quarantine on the first start of a hub whose log was made in the same provisioning | `storage/recover.ts:823-845` records now + 360 000 ms when `quarantine_until` is 0; `storage/program.ts:64` writes the 0 | Joins, approvals, grants and sessions are refused for six minutes (README § Run the installed Hub). [Decision 4](#decisions-for-the-owner). |
| The feed listener on a Unix socket | `program/config.ts` listeners, `server/startup.ts:54-70`, `program/ports.ts:24-46`; the dashboard program accepts only loopback HTTP, `packages/front/src/config.ts:52-66` | While the hub is down, another account could take a loopback port and receive the front secret ([front README](../packages/front/README.md)). A socket in `/run/jig-hub` (0700) closes that. |
| A local mode for the dashboard program | `packages/front/src/config.ts:20-28` has two Tailscale modes; `packages/front/src/front.ts:42-52` and `packages/front/src/tailscale.ts:26-27` are the only identity | Listens on `localhost:8450` (IPv4 and IPv6), asks the kernel which account owns the connecting socket (`/proc/net/tcp`, `tcp6`), and passes `front:<login>@localhost` only for the installing person. Refuses any `Host` but the origin, against DNS rebinding. Also serves an SSH tunnel, whose end runs as the person. |
| Several dashboard origins | `server/relay.ts:164-171` and `server/auth.ts:269` know one `dashboardOrigin` | Local access and Tailscale at once. |
| Units for the hub and the dashboard | Only `packages/dispatcher/src/host/unit.ts:23-47` writes one | `unit` commands that print a sandboxed system unit. |
| A hub upgrade moves the pinned release manifest | `storage/program.ts:72-80` and `storage/connection.ts:277` refuse another `expectedManifestDigest` for the life of the database | Today a new release cannot start on the old database. |
| The installer | No command exists; `packages/harness/src/verb-commands.ts:133-136` installs `jig` alone | `jig hub install`, `status`, `repair`, `upgrade`, `uninstall`, `webhooks`. |

**Waits that protect something and stay.** The quarantine after a restore or an
unproven handover (`storage/recover.ts:831-835`): hosts may hold leases the
restored copy does not know. The first scan for lapsed attempts six minutes
after every start (`program/lapses.ts:13`): a host asks at least every five
minutes, so finished work arrives before its attempt lapses. A join code's ten
minutes and five failures (`storage/joins.ts:33-34`); the five-minute work
lease (`storage/lease.ts:38`).

## Without webhooks

The hub always polls, and a webhook only makes a read come sooner
(`intake/schedule.ts`). The person is told, at the end and by `jig hub status`,
the normal polling cadence (API holds, failures, or a long scan can delay a
pass): issues every 5 minutes (`LIST_MS`, newest 1,000 open issues; older ones
stay unknown until they change); managed pull requests every 90 seconds
(`PULL_MS`), or 5 minutes while waiting on review or a hold (`QUIET_POLL_MS`);
other open pull requests hourly (`SCAN_MS`, `readOpen`).

`jig hub webhooks add <public address>` adds them later, without a new
install: it makes the secret file, adds a loopback webhook listener to
`hub.json`, restarts the hub, and registers the webhook on each repository
through GitHub's API, with a token that may manage webhooks asked once at a
hidden prompt and not kept. Making the address reachable from GitHub is the
person's: a reverse proxy, a tunnel of their choice, or Tailscale Funnel.
`jig hub webhooks remove` deletes them at GitHub and in `hub.json`.

## Run again, upgrade, repair, remove, more machines

Each step checks `/etc/jig-hub/install.json` (answers, versions, paths; no
secret): matching state is skipped, missing state is made, and unexpected drift
(unmanaged files, accounts, or hand-edited config) stops and names it without
overwriting. Changed answers reconcile only the derived entries they own (clone,
config fields, binding, grant, origin) and update the record. Key and recovery
log are made once, so a half-way run repeats safely; dead joins expire in 10m.

| Command | What it does | What it keeps |
| --- | --- | --- |
| `jig hub install`, again | No-op when nothing changed; reconciles changed answers (repository, concurrency, Tailscale) and renews an expiring 90-day grant or host key (within its 14-day rotation window) | Everything |
| `jig hub status` | Services, readiness, quarantine, machine grant, token and 90-day grant/key expiry (warns in the last 14 days), polling cadence | |
| `jig hub repair` | The checks of a run again against the record: modes, owners, units, the binding, the grant, then a restart. A lost database is sent to [back up and restore](../packages/hub/README.md#back-up-and-restore), never rebuilt silently | Key, log, data |
| `jig hub upgrade --release <folder>` | Checks the signed successor, takes a backup, holds new offers, waits for running agents up to a limit, stops the services, installs the new folder beside the old, updates the digests, starts, resumes | The old release folder, for a return through the same command |
| `jig hub uninstall` | Revokes the machine, removes services and release folders | Data, key, log, the accounts and the agents' unpublished work |
| `jig hub uninstall --purge` | After typing the repository's name: also the data, the accounts and the webhooks | Nothing; GitHub tokens are deleted by the person at GitHub |

More machines: the hub's listener for machines is then reached over HTTPS,
as for any remote host. `jig machine install --hub <address> --fingerprint
<sha256>` does stage 6 alone on the new machine; `jig hub approve` shows the
person both fingerprints to compare, since there they are the only channel.
Moving the hub itself is a backup and restore under the same instance.

## Which systems

Linux with systemd first: the agents' isolation needs `bubblewrap`. macOS
later needs an isolation for the agents without `bubblewrap` (the largest
part: managed work refuses to run without one), `launchd` daemons with
`UserName` for accounts made by `sysadminctl`, and the owner of a loopback
connection read through `libproc` instead of `/proc`.

## Testing on a clean machine

Each GitHub-hosted Linux runner is a fresh virtual machine with systemd and
passwordless `sudo`. A new job builds a signed test release with a test key,
starts the [loopback forge](../tools/packages/first-run-forge.ts) and the
first-run test's scripted agent, and runs `jig hub install` with every answer
as an option and every secret as a file (the forge's address is an option,
which GitHub Enterprise Server needs too). It checks that the dashboard
answers the runner's account at `localhost:8450` and refuses a second
account; that an issue started there becomes one draft pull request; and
that no secret's value appears in the output, the journal or any process's
arguments. It runs the install again (including 90-day grant/key renewal),
kills setup at each step and reruns it, then later upgrades and uninstalls.

## Build order

The smallest set that gives a working install, each one pull request:

1. **Webhooks optional** (S). Done when a hub with no webhook listener and
   no secret starts, polls, and gives polling the whole budget.
2. **No first-start quarantine for a new log** (S; after decision 4). Done
   when a hub provisioned with a new log admits a join at once, and a restore
   and an unproven handover still wait six minutes.
3. **Feed on a Unix socket** (M). Hub listener and the dashboard program's
   `hubUrl`. Done when the first-run test runs over the socket and the front
   README's warning about other accounts no longer applies.
4. **Local dashboard mode** (M; after 3). Done when the kernel-reported
   account is the only identity passed, another account and a foreign `Host`
   are refused, and a passkey unlock works at `http://localhost`.
5. **Unit commands for the hub and the dashboard** (S). Done when both
   print a sandboxed system unit that the first-run fixture starts.
6. **A hub release folder** (M). One signed folder with the hub, the app, the
   dashboard program, the dispatcher, the harness, the agent plugin and the
   Bun it was tested with, built by a release tool beside the harness's.
   It publishes nothing. Done when the test job verifies one.
7. **`jig hub install` and `status`** (L; after 1 to 6), with the
   clean-machine job. Done when that job passes install, rerun, killed-run
   and manual 90-day grant/key renewal checks.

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

1. **Administrator rights.** The command needs `sudo` once, to create
   `jig-hub` and `jig-agents`; without it the command refuses.
   *Recommended.* Running everything under the person's own account saves
   one prerequisite, but every program the person runs could then read the
   agents' sign-in, the write token and the hub's key, against the rule
   that the agents' program has its own system user.
2. **Two GitHub tokens.** One read-only for the hub, one read-write for the
   agents' account. *Recommended.* One token in both places saves a token
   to create and renew, but lets the hub write to the repository by itself,
   which today only the agents' publisher can.
3. **The command approves its own machine.** It compares both fingerprints
   itself and the person's single "Go ahead" approves the access.
   *Recommended.* Asking the person to compare the fingerprints costs a
   question they cannot answer better than the program, since the same
   program shows both sides; a remote machine still asks the person.
4. **No six-minute quarantine on a brand-new hub.** Skipped only when the
   recovery log was made in the same provisioning, so no lease can exist.
   *Recommended.* Keeping it makes every install, and the clean-machine
   test, wait six minutes before the machine joins and the dashboard opens.
5. **The first installable release offers local access only.** Tailscale
   follows as the next pull request after the smallest set. *Recommended.*
   Waiting for Tailscale adds one medium change before the first release,
   but a phone reaches the dashboard from the start.

## Where a decision record would be needed

This design adds no ADR. Decision 3 amends the trust section of
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
(the approving person is shown the fingerprint) and
[registering a dispatcher](hub-interfaces.md#registering-a-dispatcher). That
section also puts the hub in a container where agents run; it needs an
amendment that a sandboxed system service under its own account counts.
Decision 4 changes a rule of
[opening recovered storage](../packages/hub/README.md#opening-recovered-storage).
The kernel's owner of a loopback connection as a person's identity is a new
kind of front and needs an ADR of its own.

## Left out

A hub reachable from the internet by default; a GitHub App, which stays the
way for webhooks across many repositories; containers, where systemd's
sandbox separates the accounts; a release date: releases are paused, and
v0.442.6 of the old line stays the published release.
