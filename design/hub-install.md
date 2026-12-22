# Installing the hub on one machine with one command

**What problem this solves.** Jig comes in two steps: Jig in your session, and
Jig with a hub, which starts work by itself on one machine or many. Step 2 on
one machine follows the [installed hub procedure](../packages/hub/README.md#run-the-installed-hub)
and the [operator guide](../docs/runbooks/hub.md).
The command uses the documented programs and sign-in. New installer work is
the build wrapper, machine checks, account and service units, protected
copy, credential staging and validation, source ID lookup, the unused webhook
secret, automatic approval and recovery, and renewal checks. The guides
describe the underlying operations.
This extends [plan item 64](plan.md).

## First-version rules and reuse

- **Building from a source checkout.** The first version builds and signs the
  hub, front, dispatcher and harness from a local clone with a key made for
  this machine (`tools/packages/harness/release.ts` signs and publishes
  nothing; `.github/workflows/release.yml` is paused).
- **Direct host install under proven isolation.** Under
  [ADR-0038](../docs/adr/ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md)
  (amending [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine)),
  the first single-machine version runs the hub directly under its own OS
  account (`jig-hub`, separate from `jig-agents`) without a container. It ships
  only once an automated test proves that agents' programs cannot reach hub
  secrets or the dashboard connection — including while the hub is stopped,
  starting or restarting. Every install without that proof, and every
  multi-machine install, keeps ADR-0016's container rule.
- **Dashboard sign-in through Tailscale only.** The first version reaches the
  dashboard only via the [Tailscale Serve front](../packages/front/README.md#what-it-lets-through)
  from a second signed-in device (on the hub machine, access depends on whether
  Serve supplies the granted login). The hub's browser session has no sign-in
  route; its one-time viewer token is for CLI access.
- **Owner's chores off at install.** The machine joins without
  `--owner-eligible`, keeping notices, labels and board updates off at install
  in the first version; enabling them is a near-front later step below.
- **Enrollment and the six-minute wait.** The installer asks the person to
  confirm the scope, compares both fingerprints from its join against that
  pending request, and saves scope and join identifiers before approval so a
  rerun identifies the exact approval even before the host saves its key. A new
  hub waits six minutes before accepting `approve`, `grant`, `allow`, `token`,
  `dispatch`, `take-over` (`program/administration-channel.ts:227-234`) or a
  join (not `bind-source`), and the command uses that time for questions.
- **Webhooks off.** Front mode requires a `webhooks` listener
  (`program/config.ts:213-218`) and a GitHub source requires a webhook secret
  (`program/sources-config.ts`), so the command keeps the listener on loopback
  with a fresh random placeholder secret and registers no webhook.

**Keeping container distribution clean.** Because a container image is a
required later distribution (organizations may require it), the four pull
requests keep all host paths, account names, systemd units and Tailscale Serve
wiring in `tools/hub-install/`, never in `packages/hub/`, and keep the
hub-to-front boundary reusable in a container or shared pod. Today
`packages/hub/src/` (`program/config.ts`, `run.ts`, `server.ts`,
`server/relay.ts`, `program/secret-file.ts`) already reads every path and
`{hostname, port}` address from `hub.json`, hardcodes no OS account or
Tailscale call, serves `/ready` on `feed`, stops on `SIGTERM`/`SIGINT` within
`shutdownMs`, and allows root-owned read-only mounted secrets by default. What
stands in a container's way today: `program/token-renewal.ts` requires
systemd's `CREDENTIALS_DIRECTORY` and calls `fchownSync`; `program/sources-config.ts`
(`linear.tokenFile`) and `push/vapid.ts` (`<signingKeyFile>.vapid`, also
written beside `signingKeyFile`) require exact mode `0o600`, rejecting
read-only mounted secrets; hub listeners bind `{hostname, port}` addresses
only (no Unix socket); and `packages/front/src/` restricts `hubUrl` to loopback
(`config.ts`), rejects root-owned read-only mounted secrets (`files.ts`), and
assumes Tailscale (`front.ts`, `own-name.ts`).

## The session

**Prerequisites.** Linux with systemd; `sudo`; Bun, `git`, `gh`, `openssl`,
`bubblewrap` with user namespaces and Claude Code or Codex at root-owned paths;
any [tools and dependencies the target repository needs](../packages/hub/README.md#the-workspace-of-an-attempt).
Sign Tailscale in, enable Serve and HTTPS as needed, and have a second
signed-in device. Use a GitHub repository you own or belong to, get any
required token approval, and stop any earlier hub or dispatcher writing to it.

```text
$ git clone https://github.com/jig-harness/jig && cd jig
$ bun install --frozen-lockfile
$ bun tools/hub-install/main.ts
Jig with a hub, on this machine.
Checking this machine (nothing changes yet)
  ok  Linux with systemd, sudo, bun, git, gh, openssl, bubblewrap, claude
  ok  only the installing person has a login here; required ports available
  ok  Tailscale is up: the dashboard will be https://builder.example.ts.net:8450
Building the programs from this clone (commit 0cf6baf654)
  ok  built and signed with a key made for this machine

This will
  - create two system accounts: jig-hub (the hub) and jig-agents (the agents)
  - copy the programs to /opt/jig/0cf6baf654, owned by root
  - start the hub and its dashboard now and at every boot
  - share the dashboard on your tailnet at https://builder.example.ts.net:8450
Go ahead? [Y/n]
[sudo] password for alice:
  ok  accounts, programs and the hub's key
  ok  hub started, its key is sha256:3f9c…e1

A new hub waits six minutes before it accepts joins, access grants or work.
The questions come meanwhile.
Repository to work on (owner/name): acme/app
GitHub access. Create two fine-grained tokens for acme/app at
https://github.com/settings/personal-access-tokens/new
  1. Reading:    Contents, Issues, Pull requests, Checks, Actions,
                 Commit statuses: Read-only
  2. Publishing: Contents, Issues, Pull requests: Read and write
Paste token 1 (hidden):
Paste token 2 (hidden):
  ok  two distinct tokens can read acme/app
      The installer checks access. The permissions you chose limit each token.
The agents' sign-in. In another terminal run: claude setup-token
Paste the token it shows (hidden):
  ok  acme/app is this hub's to work on; its clone is ready
This machine joins for acme/app, one agent at a time, no owner duties. Join? [Y/n]
Waiting for the six minutes to end (2:41 left)
  ok  alice@example.com (your Tailscale login) may open the dashboard
  ok  this machine joined: code 7KQ-2M, keys sha256:a1…07 and sha256:9e…c4
  ok  the agents' service started

Jig is running.
  Dashboard   https://builder.example.ts.net:8450 on a second device signed
              in as alice@example.com. On this machine, access depends on
              whether Serve supplies your login.
  Start work  open an issue there and choose Dispatch
              The first attempt checks agent sign-in and publishing access.
  Changes     without webhooks Jig normally reads issues every 5 minutes, its
              own pull requests every 90 seconds, others every hour
  Again       run the same command to resume or see what needs attention
```

Defaults are one agent and the [host guide's model and limits](../packages/hub/README.md#run-work-on-a-host).
For Codex, the person completes device login for `jig-agents`. Without a
terminal, answers are options and secrets are files.

## The steps, and what running again does

Privileged operations use system tools. Hub and dispatcher commands run as
their service users from the root-owned copy. Recognize an existing install
before checking ports, reuse only files, accounts and units marked as this
install, and refuse conflicts and concurrent runs.

| Step | Stopped in the middle, running again |
| --- | --- |
| Checks | Change nothing; run again after the fix. |
| Build in the clone | Builds into a fresh folder again; a half folder is removed. |
| Accounts `jig-hub`, `jig-agents`, lingering | Present with the marker: kept. |
| Copy to `/opt/jig/<commit>` | Copied to a temporary name and renamed; a leftover temporary is removed. A run from another commit stops: upgrading is a later step. |
| Key, front secret, webhook secret | Generate privately and commit whole files once. Stop on invalid existing state. |
| `hub.json` (root-owned), `provision` | Written whole and renamed; `provision` makes only what is missing. |
| Hub and front units, Tailscale Serve | Keep the matching services and private Serve route. Refuse collisions and public exposure. The hub keeps the end of the six minutes. |
| Tokens and agent sign-in | Validate each GitHub credential separately; ask for missing or invalid values. Keep valid agent sign-in and finish incomplete Codex device login. |
| Resolve source IDs, configure `hub.json`, restart, `bind-source` | Skip a matching configuration and binding. Refuse a registry-managed source or a source with another active writer. |
| `jig-agents`: `jig install`, `gh`, clone, `host.json`, `publisher.json`, `agent.env` | Clone made under a temporary name; files written whole. |
| After the wait: `allow` | Keep a current matching grant. Renew it when due. |
| `join` and `approve` | Keep a valid local enrollment. An unused approval expires. If the hub enrolled the host before the local file was saved, match the recorded signing fingerprint against `hosts` and revoke that enrollment before rejoining. Stop on ambiguous or expired state. |
| Renew host key and grants (90 days) | In the last 14 days run `rotate`, `grant` and `allow` when due. Print expiry on every run. |
| The dispatcher's printed `unit` | Enable and start it once the enrollment and host checks pass. |

The grant is `work.read`, `work.operate`, `health.read`, `fleetScope: all` for
the Tailscale login of this machine's user. The machine joins without
`--owner-eligible`.

## Secrets

The installing person and root are trusted. Stage pasted credentials in a
private runtime directory (mode `700`), copy by path to private files (mode
`600`), and rename each complete file with its final owner and mode. Keep
values out of arguments, logs and recorded sudo input. On rerun, remove only
this install's staging files and verify every destination before reuse
(including that the hub, `gh` and Git share the read token). Caller-supplied
secret files stay with the caller. Sandboxed agents have only the mounts and
model access allowed by the [harness](../packages/README.md#the-agents-isolation).

| Secret | Where it goes | Who could read it |
| --- | --- | --- |
| Release signing key | Private file outside the clone; build signs with it and installer passes its public key. | Installing person, root |
| Hub signing key | Private file for the hub; only its public fingerprint goes to the joining host. | `jig-hub`, root |
| Front secret | Private file shared by hub and front, sent over the protected hub-to-front boundary. | `jig-hub`, root |
| Placeholder webhook secret | Private file read by the hub, with no external sender. | `jig-hub`, root |
| GitHub read token | Hub token file and `jig-agents` (`gh` and Git fetch); sent to GitHub. | Person, both service accounts, root |
| GitHub publish token | Publisher's private token file outside the agent sandbox; sent to GitHub. | Person, `jig-agents`, root |
| Claude setup token | Private `agent.env`, passed through dispatcher and harness to the agent. | Person, `jig-agents`, root, the agent |
| Codex sign-in | Private `CODEX_HOME`; harness attaches it to allowed provider calls outside the sandbox. | `jig-agents`, root |
| Join token, keys, host credential | Poll token and temporary key stay in memory during join; hub seals credential to host; host saves credential and signing key privately. | Each account sees what it handles; dispatcher alone holds its private keys; root can read both |
| Tailscale node and TLS credentials | Existing Tailscale sign-in and Serve certificates; front receives a login name. | Tailscale service, root |

## Listeners

| Listener | Who can reach it | What they get |
| --- | --- | --- |
| Tailscale Serve, HTTPS 8450 | Devices allowed by the tailnet | Dashboard for the granted login (`403` without identity). |
| Front socket in hub's private runtime dir | `jig-hub`, root (Serve) | Dashboard as the login Serve names. |
| Hub `feed` (protected front boundary) | `jig-hub`, root (and local readiness if kept separate) | Feed access requires the front secret or viewer token; the boundary prevents `jig-agents` from claiming it or reading the front secret during hub stop, start or restart. |
| Hub `host`, loopback | Local programs outside agent isolation | Enrollment accepts join requests; host calls require enrolled credentials. |
| Hub `webhooks`, loopback | Local programs outside agent isolation | Refusal without the webhook secret. |
| Admin socket beside the database | `jig-hub`, root | Every server command. |

## Pull requests, in order

1. **Programs from a clone** (S). Wrap the existing package and plugin builds
   and harness signing. `tools/packages/hub-install-build.test.ts` builds the
   same commit twice with stable package digests and checks installation and
   provisioning with the built set.
2. **Accounts and a running hub** (M). Add checks, accounts, private files,
   configuration, provisioning, protected hub-to-front boundary, service units
   and Serve setup. `tools/packages/hub-install-hub.test.ts` provides the
   [ADR-0038](../docs/adr/ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md)
   proof: it checks readiness, the front, and that programs under `jig-agents`
   (and inside agent sandboxes) cannot reach any hub secret or the hub-to-front
   connection while the hub is running, stopped, starting or restarting.
3. **Source and agents' setup during the wait** (M). Get answers, install
   credentials, bind the source, sign in `gh` and prepare the clone and host
   files. `tools/packages/hub-install-agents.test.ts` checks binding, secret
   destinations and safe resumption with sudo recording enabled.
4. **Grant, enrollment and agents' service** (M). On a fresh Linux virtual
   machine, `tools/packages/hub-install-clean-machine.test.ts` installs with
   a loopback forge, scripted agent and Serve headers supplied to the socket,
   verifying dispatch produces one draft pull request and stopping/rerunning
   around approval and redemption leaves one enrolled host. Acceptance also
   requires a person to run the documented setup on clean Linux with real
   GitHub credentials and an agent login, open real Tailscale Serve from the
   supported device, dispatch an issue to a draft pull request, and record
   whether the host's own browser works with the supported Serve setup.

## Later steps

1. **Hub container distribution (required).** Organizations may require a
   containerized hub: deliver a built, signed and published hub container image
   (publishing stays the owner's decision) using the same `hub.json`, secrets
   as read-only mounted files (clearing the `token-renewal.ts`,
   `sources-config.ts`, `vapid.ts` and `front` gaps above), `/ready` health
   checks, `SIGTERM` stop, database and recovery log on a persistent volume,
   and upgrade with rollback.
2. **Owner's chores on an installed machine.** Turning on notices, labels and
   board updates requires: (a) `grant hub.json <host> --scope <file> --owner-eligible`
   for an [owner lease](../GLOSSARY.md#owner-lease); (b) publisher token rights
   (`Issues` and `Pull requests` read/write for labels and comments, `Contents`
   read/write if notices use a branch, and GitHub Projects write or the
   tracker's write credential for boards); and (c) per-repository opt-in in
   `.config/jig.yaml` (`dispatch.labels.enabled: true`, `dispatch.notices_branch`,
   `issue_tracker.github.states_from: project` with `issue_tracker.github.project`
   or `issue_tracker.states.pr_open`).
3. **Further follow-ons.** Browser sign-in without Tailscale, webhooks (without
   them, an unmanaged pull request closed or merged elsewhere can stay open),
   cutting the six-minute wait, upgrade and removal, expired enrollment
   recovery, published signed releases, multiple machines and macOS.
