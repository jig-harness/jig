# Installing the hub on one machine with one command

**What problem this solves.** Jig comes in two steps: Jig in your session, and
Jig with a hub, which starts work by itself on one machine or many. Step 2 on
one machine takes manual stages today: system accounts, secret files, a
hand-written `hub.json` with package digests, provisioning, a binding, a viewer
grant, an enrollment with fingerprints compared by eye, a unit file, and a
trusted front (Tailscale today). With this built, a person runs one command,
answers questions with defaults, supplies credentials, and gets a running hub
and an authenticated dashboard on the same machine. Nothing is built yet; this
extends [plan items 49 and 64](plan.md) and the
[installed hub procedure](../packages/hub/README.md#run-the-installed-hub).
The command's output says Jig, the hub, the dashboard, this machine and the
agents; dispatcher, harness and front stay internal words of this text.

## The session

**Prerequisites.** A Linux machine with systemd and `sudo`; a signed
standalone `jig` release with the install command and its matching hub
release folder; `bubblewrap`, `git`, `gh` and Claude Code or Codex installed
where every account can run them; a GitHub account with write access to the
repository. No network product is needed.

**Preflight (unprivileged; any failure names the fix and stops).** First read
`/etc/jig-hub/install.json`: if an install exists, enter
[run-again mode](#run-again-upgrade-repair-remove-more-machines) and verify
its systemd sockets instead of checking free ports. Otherwise verify: Linux
with systemd and supported architecture; release signature against `jig`'s
trust key and manifest digests; `bubblewrap` isolation (unprivileged user
namespaces allowed); `git`, `gh` and agent at root-owned paths; loopback ports
8450 (dashboard) and 8451 (machines) free on IPv4 and IPv6; synchronised clock
and disk space; no unmanaged `jig-hub` or `jig-agents` user; `$XDG_RUNTIME_DIR`
on tmpfs, `0700` and caller-owned; both GitHub tokens read the repo (first
publish checks write access); valid agent sign-in format (the live check runs
under `jig-agents` after provisioning, before work starts).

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
  - create two system users: jig-hub (the hub) and jig-agents (the agents and their sign-ins)
  - install release 1.0.0 in /opt/jig/1.0.0, readable by all, writable by root
  - keep the hub's data in /var/lib/jig-hub, the agents' in /var/lib/jig-agents
  - enroll this machine for acme/app, queue default, 1 agent at a time, with owner duties
  - hold ports 8450 and 8451 with systemd sockets and start two services at boot
  - let you, alice, sign in to the dashboard at http://hub.localhost:8450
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
  Dashboard     http://hub.localhost:8450 (opening your one-time sign-in link)
                reopen any time: jig hub open
  Start work    open an issue in the dashboard and choose Dispatch
  Changes       Jig normally checks issues every 5 minutes and other pull
                requests hourly. It checks its own pull requests every 90
                seconds, with a five-minute minimum between quiet reads.
  Check         jig hub status
```

Repository defaults to the current folder's GitHub `origin`, model to an
installed agent's default, concurrency to one. Non-interactive runs require
every answer as an option and GitHub tokens as files (`--read-token-file`,
`--write-token-file`). Claude takes `--agent-token-file`; Codex uses device
sign-in as `jig-agents`. If decision 3 keeps
the six-minute wait, enrollment and `jig hub open` wait until it ends.

**Secrets.** Because `sudo` can record stdin and terminals, no secret passes
through `sudo`. After confirmation, the unprivileged CLI writes secrets to a
`0600` file in `$XDG_RUNTIME_DIR` (tmpfs) and passes its path to the verified
release's privileged helper, which opens it with `O_NOFOLLOW`, verifies via
`fstat` a regular file owned by `SUDO_UID` mode `0600` in a `0700` dir,
installs each secret atomically (`0600`, service owner), and deletes the file
in `finally` (next run cleans leftovers after a kill). No secret enters the
record, arguments, journals or unit `EnvironmentFile=` (the runner reads its
private `signIn` file directly); Claude's `setup-token` prints in its terminal.

**Ports and browser sign-in.** Systemd `.socket` units hold `127.0.0.1:8450`
and `[::1]:8450` (`auth`), `127.0.0.1:8451` and `[::1]:8451` (`host`),
`/run/jig-hub/feed.sock` (`0600`, `jig-hub`, for `/ready` and a future front),
and `/run/jig-hub-open/open.sock` (`SocketUser=<installer>`, `SocketMode=0600`
in root-owned `0755` dir) from boot across restarts and upgrades. Bun 1.5.0
passes these listening fds straight to `node:http` `server.listen({ fd })`,
preventing port takeover while stopped. The hub serves the dashboard directly
in `authMode: "hub"`, needing no local front. `jig hub open` (and install's
end) calls `open.sock` without `sudo` to mint a short-lived, single-use URL
`http://hub.localhost:8450/auth/open#<token>`. The fragment stays out of
HTTP request URLs and referrers. Run `jig hub open` again if the link expires.
`/auth/open` exchanges the token by `POST` for an `openSession()` session
and redirects to `/`. The `__Host-jig_session` cookie (`HttpOnly; Secure;
SameSite=Lax; Path=/`) belongs to `hub.localhost` across its ports. Keep the
`Host`, `Origin` and `X-Jig-Csrf` checks. A managed agent's `--unshare-all`
sandbox (`packages/harness/src/isolation.ts:271-286`) cannot reach these
sockets. Other local accounts and host-network containers can connect to
both loopback ports. On 8450 they see a sign-in page and protected APIs return
`401`. On 8451, signed host operations require a host credential and some
challenge routes accept unauthenticated requests. Open `/v1/join` only during
installation or an explicit admin window. The hub may use the loopback peer
owner as an additional check.

## Today's manual stages

| Today | Becomes | Why |
| --- | --- | --- |
| 1. System users | **Done**: `jig-hub` runs the hub; `jig-agents` runs the agents | `jig-agents` alone holds agent sign-ins and the write token ([hosted-hub.md](hosted-hub.md#what-a-team-chooses)). |
| Signing key | **Done**: Ed25519 in `/etc/jig-hub/secrets/` (`0600`, `jig-hub`); fingerprint derived | Made once; never replaced on rerun. |
| Front and webhook secrets | **No longer needed** for local no-webhook installs | Local access uses `authMode: "hub"`; webhooks stay optional. |
| GitHub read token | **Still the person's** to create; stored for `jig-hub` and copied for `jig-agents` (`gh` stdin login and git credential helper for clone fetches) | Keeps `gh` and clones strictly read-only, matching [hub README](../packages/hub/README.md#run-work-on-a-host). |
| GitHub write token | **Still the person's** to create; stored only in `jig-agents`'s `publisher.json` `tokenFile` (`0600`) | Only the publisher holds write authority. |
| Agent sign-in | **Still the person's**: one paste for Claude (private `signIn` file), device login for Codex | Verified under `jig-agents` after provisioning, before work starts. |
| 2. Build and install | **Done**: copied from signed release; `jig-agents` gets its own `jig` install from it | Replaces local builds; digests derived from the signed manifest. |
| 3. State dir and `hub.json` | **Done**: `/var/lib/jig-hub` (`0700`); root-owned `hub.json`; repo/owner IDs from GitHub API; random `hub-<8 hex>` instance ID | A copied instance name would hide a second hub ([ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)). |
| 4. Provision, bind, grant | **Done**: `provision`, `bind-source … bind` (hub store), `allow` (`work.read`, `work.operate`, `health.read`, `fleetScope: all`) | Web Push, merge capability and CLI tokens remain separate owner setup. |
| 5. Dashboard front | **No longer needed** locally; Tailscale added later in `authMode: "both"` | The hub's `auth` listener serves the dashboard directly on 8450. |
| 6. Clones, configs, enrollment, units | **Done**: clones, `scope.json`, `host.json` (no pickup label), `publisher.json`, local join approval ([decision 2](#decisions-for-the-owner)), systemd `.socket` + sandboxed `jig-hub` service ([decision 1](#decisions-for-the-owner)), `jig-agents` user unit with lingering | Repo-specific tools stay the person's; local join verifies code, both fingerprints and terms privately. |

## What must change in the code

Paths are below `packages/hub/src/` unless they name another package.

| Change | Where today (on `main`) | Why |
| --- | --- | --- |
| Reconcile closed/merged unmanaged PRs without webhooks | `intake/github-queries.ts:127-130,156-159` (`PULLS_QUERY` lists all states; `OPEN_PULLS_QUERY` open only); `intake/inventory-scan.ts:185-207`; `storage/pull-readiness.ts:328-333` selects Jig-opened, taken-over and configured-author PRs | A stored open PR outside that set can stay stale after a close or merge. After a complete open listing, directly refresh missing open rows to learn their state, as `issue-listing.ts` does for issues. |
| Optional webhook listener, secret and budget share | `program/config.ts:213-218,257-263`; `server/startup.ts:161-169`; `program/ports.ts:24-46`; `server/routes.ts:185-191`; `program/sources-config.ts:101,113-124,235,248,553-557`; `program/github-source-budget.ts:32-36` | Open no webhook port and need no placeholder secret. With no webhook secret the existing split returns only the delivery share to repository polling and preserves `reserve` and `probes` (`adapters/sources/github-budget.ts:13-25`). |
| Optional skip of first-start quarantine for a brand-new log | `storage/recover.ts:823-845`; `storage/program.ts:64` | Admissions and `openSession()` wait six minutes today ([decision 3](#decisions-for-the-owner)). Skip only with durable proof under the fence of a never-served database and empty matching log. |
| Systemd passed sockets, Unix `feed` and `/v1/join` gate | `program/ports.ts:24-46`; `server.ts:253-275`; `server/relay.ts:107-109` (IP check on `/ready`); `server/lanes.ts:104-110` | Accept `SD_LISTEN_FDS` (IPv4, IPv6, Unix) per listener; allow Unix-socket `/ready`; close `/v1/join` unless enrollment is open so local processes cannot spend the join quota or `MAX_OPEN_JOINS = 64` (`storage/joins.ts:35`). |
| Local browser sign-in (`jig hub open`) | `identity/viewer-sessions.ts:32,194-209` (12-hour sessions); `server/routes.ts:193-200`; `server/reply.ts:340-344` (clears session cookie); `packages/app/src/live-viewer.ts:965` | Add `/auth/open` one-time fragment redemption -> `__Host-jig_session`, the `open.sock` minter, and the sign-in screen. (Later Tailscale in `"both"` mode also needs `server/relay.ts:164` and `server/auth.ts:269` for multi-origin on both `auth` and `feed`.) |
| Service units and private runner sign-in | Only `packages/dispatcher/src/host/unit.ts:23-47` exists (line 33 emits `EnvironmentFile=`); `packages/dispatcher/src/host/runners.ts:147-160` reads `signIn` without mode check | Add `hub unit` (`.socket` + sandboxed `.service`); omit `EnvironmentFile=` when every runner uses `signIn`; enforce `0600`/owner check on `signIn`. |
| Upgrade manifest move and installer CLI | `storage/program.ts:72-80`, `storage/connection.ts:277` freeze `expectedManifestDigest`; `packages/harness/src/verb-commands.ts:133-136,154-157` | Allow upgraded hub releases on the existing database; add `jig hub install`, `open`, `status`, `repair`, `upgrade`, `uninstall` and `webhooks`. |

**Waits that stay.** Restore/handover quarantine (`storage/recover.ts:831-835`);
6-min first lapse scan (`program/lapses.ts:13`); 10-min / 5-failure join code
(`storage/joins.ts:33-34`); 5-min work lease (`storage/lease.ts:38`).

## Without webhooks

The hub polls without webhooks (`intake/schedule.ts`). `jig hub install` and
`jig hub status` report normal cadence (API holds, failures or long scans can
delay a pass): issues every 5 minutes (`LIST_MS`, open issues newest first
with up to 1,000 per listing segment); managed PRs every 90 seconds (`PULL_MS`,
with a 5-minute minimum for quiet reads, `QUIET_POLL_MS`); other PRs on
hourly inventory scans (`SCAN_MS`, `readOpen`, plus PR 1's closure check).

`jig hub webhooks add <public address>` adds them later: writes intent first,
makes the secret, enables the loopback webhook listener, restarts the hub,
lists repo hooks matching `<public address>/webhooks/github` (matching the
recorded ID, reconciling only if intent is pending, otherwise stopping),
subscribes to `issues`, `issue_comment`, `pull_request`,
`pull_request_review`, `pull_request_review_comment`,
`pull_request_review_thread`, `check_run`, `check_suite` and `status` with a
one-time token (not kept), stores hook IDs and verifies delivery. Reachability
is the person's (proxy, tunnel or Tailscale Funnel). `jig hub webhooks remove`
asks for a fresh token, confirms remote deletion before dropping IDs, cleans up.

## Run again, upgrade, repair, remove, more machines

One setup lock guards `/etc/jig-hub/install.json` (intended and verified
state, never secrets). Write intent before each step, verify state on retry,
skip unchanged state, and refuse unmanaged files, accounts or edits. Keep the
key and recovery log; enable work only after binding, grants, enrollment and
the live agent check pass; apply scope reductions and verify revocation before
enabling new scope (recover a committed join by ID or revoke before retry).

| Command | What it does | What it keeps |
| --- | --- | --- |
| `jig hub install`, again | No-op when unchanged; reconciles changed answers (repository, concurrency, Tailscale) and renews an expiring 90-day grant or host key (within its 14-day window) | Everything |
| `jig hub open` / `status` | Mints a one-time dashboard sign-in link (`open`); shows services, sockets, quarantine, 90-day expiry warnings and polling cadence (`status`) | |
| `jig hub repair` | Rechecks modes, owners, units, binding and grant against the record and restarts; sends a lost database to [back up and restore](../packages/hub/README.md#back-up-and-restore) | Key, log, data |
| `jig hub upgrade --release <folder>` | Verify signed successor, manifest, tested transition and host compatibility; back up, drain, swap (sockets stay held), verify handover and readiness, resume; use recovery when storage prevents return | Old release and backup |
| `jig hub uninstall` | Revokes the machine, removes services, sockets and release folders | Data, key, log, accounts, unpublished work |
| `jig hub uninstall --purge` | After repo-name confirmation (and fresh webhook token if hooks exist): confirms remote hook removal before dropping IDs, then removes data and accounts | Nothing; GitHub tokens deleted at GitHub |

**More machines** is a later piece (`jig machine install`); open question: how
the machine listener becomes reachable over HTTPS
(`packages/protocol/src/hub-client.ts:54-63` — proxy, Tailscale or hub TLS)
without weakening local sockets. Moving the hub uses backup and restore.

## Which systems and testing on a clean machine

Linux with systemd first (`bubblewrap`, systemd sockets/units). macOS later
needs managed-agent isolation without `bubblewrap`, `launchd` daemons/sockets
under separate accounts, and qualified local sign-in.

In CI, a fresh GitHub-hosted Linux virtual machine (systemd + passwordless
`sudo`) builds a signed test release, starts the
[loopback forge](../tools/packages/first-run-forge.ts) and scripted agent, and
runs `jig hub install` non-interactively. It tests: `jig hub open` with no
forge token and dispatching an issue to one draft PR; a second OS user,
foreign page, host-network container and managed sandbox against IPv4/IPv6
8450/8451 and both Unix sockets; zero secret leaks in files, journals, `sudo`
I/O logs, arguments and unit environments; rerun, killed runs and renewal.

## Build order

Smallest set for a working one-machine install, each one pull request:

1. **Reconcile closed/merged unmanaged PRs without webhooks** (S). Done when
   a no-webhook test sees a closed/merged unmanaged PR update on the next scan.
2. **Webhooks optional** (S). Done when a hub without webhook listener or
   secret starts, polls, and returns only the former delivery share to polling.
3. **First-start admission** (M; if decision 3 approves). Done when a new
   fenced log admits at once while restore and handover still wait 6 min.
4. **Passed sockets, Unix `feed`, `/v1/join` gate** (M). Done when the hub
   accepts `SD_LISTEN_FDS` (IPv4/IPv6/Unix), serves `/ready` on Unix `feed`,
   and refuses `/v1/join` while closed.
5. **Local browser sign-in (`jig hub open`)** (M; after 4). Done when
   `open.sock` mints a one-time link setting `__Host-jig_session` on
   `http://hub.localhost:8450` and unauthenticated browsers see a sign-in page.
6. **ADR-0016 boundary test, units, private runner sign-in** (M; after 4 and
   decision 1). Done when the ADR amendment and CI boundary test pass, `hub
   unit` emits `.socket`/`.service` units, and dispatcher units omit
   `EnvironmentFile=` with `0600`-checked per-runner `signIn`.
7. **Signed hub release folder** (M). Done when CI builds and verifies a
   signed folder (hub, app, front, dispatcher, harness, plugin, Bun).
8. **`jig hub install`, `open`, `status`** (L; after preceding work and decision 2).
   Done when clean-machine CI passes install, rerun, killed-run and renewal.

Later: `jig hub uninstall` with `--purge` (S) and `repair` (S); manifest move
+ `jig hub upgrade` (2×M); multi-origin `"both"` mode and Tailscale (M);
`jig hub webhooks add`/`remove` (M); daily 90-day renewal timer (S);
`jig machine install` + remote HTTPS (M); Linear (S); macOS (L, after isolation).

## Decisions for the owner

1. **Run the hub as a restricted system service instead of inside a container.**
   *Recommended.* Run the hub under its own user account with Linux's built-in
   service sandbox, and prove that boundary with automated tests before
   shipping the service files. *Why:* users avoid installing and maintaining
   Docker or Podman. Today's guide starts the hub as a foreground process.
   *What the other answer costs:* the container rule preserves an extra
   isolation layer and requires an engine on each machine plus packaging and
   release checks for the image.
2. **Let the installer approve this machine's own enrollment.** *Recommended.*
   After the person confirms what this machine may work on, let the installer
   verify both fingerprints and finish enrollment; keep manual comparison for
   any second machine. *Why:* on one machine the same program prints both
   sides, so retyping codes adds work without an independent check. *What the
   other answer costs:* manual approval adds a separate fingerprint and scope
   confirmation to each install.
3. **Skip the six-minute startup wait on a brand-new hub.** *Recommended.*
   Skip it only when the hub proves its database and recovery log are brand
   new and have never run work; keep the wait after any restore or interrupted
   upgrade. *Why:* a new hub has no running agents, and skipping lets the
   install finish and open the dashboard immediately. *What the other answer
   costs:* keeping the wait avoids new startup-proof code, but leaves every
   fresh install and clean-machine test waiting six minutes before enrollment
   and the dashboard work.
4. **Use two GitHub tokens instead of one.** *Recommended.* Ask for one
   read-only token for the hub and one read-write token kept strictly for
   publishing pull requests. *Why:* the hub's credential only authorizes
   reads. *What the other answer costs:* one
   shared read-write token halves the tokens a person creates and renews, but
   gives the hub write permission.
5. **Ship local browser access first, and add Tailscale in a follow-up.**
   *Recommended.* Start with access on this machine (and over SSH forwarding),
   then add Tailscale in a follow-up. *Why:* local access can ship as soon
   as the installer and local sign-in work. *What the other answer costs:*
   phone access at launch also requires qualifying the private front and
   testing sign-in and request checks for both dashboard origins.

## Where a decision record would be needed

Record decisions 1 and 2 in
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
(and [enrollment](hub-interfaces.md#registering-a-dispatcher)) before the
service-unit PR; decision 3 in
[opening recovered storage](../packages/hub/README.md#opening-recovered-storage).
One-time local sign-in over a per-user systemd socket needs a short ADR.

## Left out

Internet exposure by default; a GitHub App (stays the path for multi-repo
webhooks); a release date (releases stay paused; v0.442.6 remains published).
