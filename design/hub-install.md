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
This extends [plan items 49 and 64](plan.md).

## What exists today, and what the first version takes from it

- **Getting the programs.** Nothing of the hub is published: no hub, front,
  dispatcher or standalone `jig` release ([packages](../packages/README.md)),
  no container image, and the release workflow is paused
  (`.github/workflows/release.yml`). The live hub runs programs built from a
  commit of this repository on its own machine, with the harness signed by a
  key made there (`tools/packages/harness/release.ts` signs and publishes
  nothing). The first version does the same: it runs from a clone.
- **The container.** [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine)
  requires a container and a separate OS user on a machine that runs agents.
  The hub's secrets stay with that user and only webhooks may be public.
  The repository ships no hub image or build definition, and existing operations
  report a live service without a container. Separate accounts protect private
  files. The front also needs a protected connection to the hub (decision 1).
- **Signing in to the dashboard.** The hub's own browser session has no sign-in
  route. Its one-time display of a viewer token is for CLI access. This install
  uses the [Tailscale Serve front](../packages/front/README.md#what-it-lets-through).
  It accepts the login Serve supplies, including on the hub machine if Serve
  supplies an allowed login. The front's explicit same-machine refusal belongs
  to its custom-name mode. The supported setup uses a second signed-in device
  and requires Tailscale (decision 2).
- **Enrollment.** The guide has a person compare the code, scope and both
  fingerprints. The installer asks the person to approve the scope and compares
  both fingerprints from the join it launched with that one pending request.
  Before approval, save the confirmed scope and the join's identifiers so a
  later run can identify the exact approval, even before the host saved its key.
- **The six-minute wait** of a new hub stays. It refuses `approve`, `grant`,
  `allow`, `token`, `dispatch` and `take-over`
  (`program/administration-channel.ts:227-234`) and a host's join, but not
  `bind-source`. The command says so and uses the time for the questions.
- **Webhooks** stay off. Today the front mode needs a `webhooks` listener
  (`program/config.ts:213-218`) and a GitHub source needs a webhook secret
  (`program/sources-config.ts`), so the command keeps the listener on loopback
  and writes a placeholder secret. No webhook is registered.

The plan reuses hub, dispatcher and front code. The required hub-to-front
boundary must be demonstrated before using this plan to ship a host install.

## The session

**Prerequisites.** Linux with systemd; `sudo`; Bun, `git`, `gh`, `openssl`,
`bubblewrap` with user namespaces and Claude Code or Codex at root-owned paths;
any [tools and dependencies the target repository needs](../packages/hub/README.md#the-workspace-of-an-attempt).
The person signs Tailscale in, enables Serve and HTTPS as needed, and has a
second signed-in device. Use a GitHub repository you own or one in an organization you belong to.
Get any required approval for both tokens and stop any earlier hub or
dispatcher that writes to the repository.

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
  1. Reading:    Contents, Issues, Pull requests: Read-only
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

The defaults are one agent and the [host guide's model and limits](../packages/hub/README.md#run-work-on-a-host).
For Codex, the person completes device login for `jig-agents`. Without a terminal,
answers are options and secrets are files. A real attempt checks the agent sign-in.

## The steps, and what running again does

Privileged operations use system tools. Hub and dispatcher commands run as
their service users from the root-owned copy. Recognize an existing install
before checking ports. Reuse only files, accounts and units identified as
this install. Refuse conflicts and concurrent runs.

| Step | Stopped in the middle, running again |
| --- | --- |
| Checks | Change nothing; run again after the fix. |
| Build in the clone | Builds into a fresh folder again; a half folder is removed. |
| Accounts `jig-hub`, `jig-agents`, lingering | Present with the marker: kept. |
| Copy to `/opt/jig/<commit>` | Copied to a temporary name and renamed; a leftover temporary is removed. A run from another commit stops: upgrading is a later step. |
| Key, front secret, webhook secret | Generate privately and commit whole files once. Stop on invalid existing state. |
| `hub.json` (root-owned), `provision` | Written whole and renamed; `provision` makes only what is missing. |
| Hub and front units, Tailscale Serve | Keep the matching services and private Serve route. Refuse collisions and public exposure. The hub keeps the end of the six minutes. |
| Tokens and agent sign-in | Validate each GitHub credential separately. Ask for missing or invalid values. Keep the agent sign-in if present and finish any incomplete Codex device login. |
| Resolve source IDs, configure `hub.json`, restart, `bind-source` | Skip a matching configuration and binding. Refuse a registry-managed source or a source with another active writer. |
| `jig-agents`: `jig install`, `gh`, clone, `host.json`, `publisher.json`, `agent.env` | Clone made under a temporary name; files written whole. |
| After the wait: `allow` | Keep a current matching grant. Renew it when due. |
| `join` and `approve` | Keep a valid local enrollment. An unused approval expires. If the hub enrolled the host before the local file was saved, match the recorded signing fingerprint against `hosts` and revoke that enrollment before rejoining. Stop on ambiguous or expired state. |
| Renew host key and grants, which last 90 days | In the last 14 days run the separate `rotate`, `grant` and `allow` operations when due. Print expiry on every run. |
| The dispatcher's printed `unit` | Enable and start it once the enrollment and host checks pass. |

The grant is the front guide's: `work.read`, `work.operate`, `health.read`,
`fleetScope: all`, for the login Tailscale reports for this machine's user.
The machine joins without `--owner-eligible` ([decision 4](#decisions-for-the-owner)).

## Secrets

The installing person and root are trusted. Stage pasted credentials in a
private runtime directory (mode `700`). Copy by path to private files (mode
`600`), and rename each complete file with its final owner and mode. Keep values out of arguments, logs and recorded sudo input.
On rerun, remove only this install's staging files and verify every destination
before reuse, including that the hub, `gh` and Git use the same read token. Inputs supplied as files
remain with their caller. GitHub and model providers receive their own credentials
over HTTPS. Sandboxed agents have only the mounts and model access
allowed by the [harness](../packages/README.md#the-agents-isolation).

| Secret | Where it goes | Who could read it |
| --- | --- | --- |
| Release signing key | Installer creates and keeps a private file outside the clone. The build reads it, and the installer passes its public key for trust. | Installing person, root |
| Hub signing key | Created privately for the hub. Only its public fingerprint is handed to the joining host. | `jig-hub`, root |
| Front secret | Private file shared by hub and front, then sent on each backend request. | `jig-hub`, root, and any process that can receive the front's backend requests. |
| Placeholder webhook secret | Private file read by the hub, with no external sender. | `jig-hub`, root |
| GitHub read token | From the person's input to a hub token file and the agents' account for `gh` and Git fetch. Both send it to GitHub. | Person, both service accounts, root |
| GitHub publish token | From the person's input to the publisher's private token file. Publisher sends it to GitHub. | Person, `jig-agents`, root. Kept outside the agent sandbox. |
| Claude setup token | Printed by Claude, then stored in private `agent.env` and passed through the dispatcher and harness to the agent. | Person, `jig-agents` processes that can read the file or service environment, root, the agent |
| Codex sign-in | Device login saves it in private `CODEX_HOME`. The harness adds it to allowed provider calls outside the sandbox. | `jig-agents` and root on the machine. The agent receives model replies. |
| Join token, private keys and host credential | The poll token and temporary key stay in memory during join. The hub seals the credential to the host. The host saves it and the signing key in a private enrollment file. | Hub and dispatcher accounts see the join and credential material they handle. The dispatcher alone holds the private keys. Root can read both accounts. |
| Tailscale node and TLS credentials | Existing Tailscale sign-in and Serve's certificate handling. The front receives a login name. | The privileged Tailscale service and root on the machine |

## Listeners

| Listener | Who can reach it | What they get |
| --- | --- | --- |
| Tailscale Serve, HTTPS 8450 | Devices allowed by the tailnet | The dashboard for the granted login. A request without an identity gets `403`. |
| Front socket in the hub's private runtime directory | `jig-hub`, root (Serve) | The dashboard as the login Serve names |
| Hub `feed`, loopback | Local programs outside agent isolation | Local readiness is public to those programs. Feed access requires the front secret or a viewer token. A separate account does not protect the front's secret during hub downtime. |
| Hub `host`, loopback | Local programs outside agent isolation | Enrollment is open to requests. Host calls require enrolled credentials. |
| Hub `webhooks`, loopback | Local programs outside agent isolation | A refusal without the webhook secret |
| Admin socket beside the database | `jig-hub`, root | Every server command |

## Pull requests, in order

These are the four installer pull requests for a direct host install. The
exception to ADR-0016 has to be approved first, with a way to protect the
backend connection even while the hub starts, stops or restarts. Keeping
the container adds image work before the service setup.

1. **Programs from a clone** (S). Wrap the existing package and plugin builds
   and harness signing. `tools/packages/hub-install-build.test.ts` builds the
   same commit twice with stable package digests and checks installation and
   provisioning with the built set.
2. **Accounts and a running hub** (M). Add checks, accounts, private files,
   configuration, provisioning, service units and Serve setup.
   `tools/packages/hub-install-hub.test.ts` checks readiness, the front and
   restart safety, including secret and listener boundaries with the hub down.
3. **Source and agents' setup during the wait** (M). Get answers, install
   credentials, bind the source, sign in `gh` and prepare the clone and host
   files. `tools/packages/hub-install-agents.test.ts` checks the binding,
   secret destinations and safe resumption with sudo recording enabled.
4. **Grant, enrollment and agents' service** (M). On a fresh Linux virtual
   machine, `tools/packages/hub-install-clean-machine.test.ts` installs with
   a loopback forge, scripted agent and Serve headers supplied to the socket.
   Dispatch produces one draft pull request. Stop and rerun around approval and
   redemption to check that the install ends with one enrolled host.
   This checks integration. Acceptance also requires a person to run the
   documented setup on clean Linux with real GitHub credentials and an
   agent login, open real Tailscale Serve from the supported device, and
   dispatch an issue that becomes a draft pull request. Record whether the
   host's own browser works with the supported Tailscale configuration.

## Later steps

Later work includes a browser sign-in without Tailscale, webhook setup, cutting
the wait, upgrade and removal, published releases, multiple machines and macOS.
A stored pull request closed or merged elsewhere can stay open without a webhook.
Clearing expired host enrollments also needs its own recovery procedure.

## Decisions for the owner

1. **May the hub run directly on the machine?** Keep the container rule until a
   tested setup protects the hub's files and its connection to the dashboard
   even during a restart. A direct install needs that proof and an approved
   exception. Keeping the rule needs an image, a runtime and container tests.
2. **Is Tailscale from a second device enough?** Yes for the first version.
   Bring a signed-in phone or computer. Same-machine access depends on the
   identity Serve supplies. Supporting this machine through Serve needs a
   tested sign-in there. Access without Tailscale needs a browser sign-in.
3. **May the install build from a source checkout?** Yes. The person installs
   build tools and waits for the build. Shipping ready-made programs first
   needs releases, signed files and a published public verification key.
4. **May this machine also handle the owner's notices, labels and board updates?**
   Leave those off at install. Turning them on makes the machine eligible for those duties once granted. Repositories that use these chores enable them separately.
