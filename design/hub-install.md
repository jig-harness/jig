# Installing the hub on one machine with one command

**What problem this solves.** Jig comes in two steps: Jig in your session, and
Jig with a hub, which starts work by itself on one machine or many. Step 2 on
one machine is the [installed hub procedure](../packages/hub/README.md#run-the-installed-hub)
and the [operator guide](../docs/runbooks/hub.md): a dozen commands by hand.
This design makes it one command that **runs the same steps in order**, each
one safe to run again. It adds no new way to sign in, no new service model and
no new release: each program and step is the guide's and runs on the live
hub, which only lacks the guide's separate accounts. What the
earlier drafts added (a local browser sign-in, ports held by systemd, a
privileged helper, a skipped wait) is cut into [later steps](#later-steps).
Nothing is built yet; this extends [plan items 49 and 64](plan.md).

The output says Jig, the hub, the dashboard, this machine and the agents.

## What exists today, and what the first version takes from it

- **Getting the programs.** Nothing of the hub is published: no hub, front,
  dispatcher or standalone `jig` release ([packages](../packages/README.md)),
  no container image, and the release workflow is paused
  (`.github/workflows/release.yml`). The live hub runs programs built from a
  commit of this repository on its own machine, with the harness signed by a
  key made there (`tools/packages/harness/release.ts` signs and publishes
  nothing). The first version does the same: it runs from a clone.
- **The container.** ADR-0016 asks for the hub in a container on a machine that
  also runs agents. No image, definition or qualification of one exists, and
  the live hub runs without one. So keeping it means building one first. The
  first version runs the hub under its own system account, as the installed
  procedure says, and the owner decides whether that is enough
  ([decision 1](#decisions-for-the-owner)).
- **Signing in to the dashboard.** In `authMode: "hub"` no route opens a
  browser session today: `openSession` (`identity/viewer-sessions.ts:194`) is
  called only by tests, and the `auth` listener serves `/auth/me` and sign-out
  only (`server/routes.ts:197-199`). A viewer token from `token` is shown once
  in the terminal, but it is a bearer credential for the command line, for at
  most 24 hours; the dashboard page sends none. The Tailscale front is the one
  sign-in that runs, and it answers a person on another device of the same
  tailnet; the machine it runs on gets `403` ([front](../packages/front/README.md#what-it-lets-through)).
  The first version uses it ([decision 2](#decisions-for-the-owner)).
- **Enrollment** stays as it is: `join` prints a code and two fingerprints, and
  `approve` takes the code and both fingerprints over the admin socket.
- **The six-minute wait** of a new hub stays. It refuses `approve`, `grant`,
  `allow`, `token`, `dispatch` and `take-over`
  (`program/administration-channel.ts:227-234`) and a host's join, but not
  `bind-source`. The command says so and uses the time for the questions.
- **Webhooks** stay off. Today the front mode needs a `webhooks` listener
  (`program/config.ts:213-218`) and a GitHub source needs a webhook secret
  (`program/sources-config.ts`), so the command keeps the listener on loopback
  and writes a random secret that nothing uses.

No change to the hub, the dispatcher or the front is needed for the first
version: the new code is the command and its build script.

## The session

**Prerequisites.** Linux with systemd; `sudo`; Bun, `git`, `gh`, `openssl`,
`bubblewrap` with user namespaces, and Claude Code or Codex at root-owned
paths; Tailscale signed in, with HTTPS on for the tailnet; no other person
with an account on the machine (the front's condition); a GitHub account with
write access to the repository; a phone or computer on the same tailnet.

```text
$ git clone https://github.com/jig-harness/jig && cd jig
$ bun install --frozen-lockfile
$ bun tools/hub-install/main.ts
Jig with a hub, on this machine.
Checking this machine (nothing changes yet)
  ok  Linux with systemd, sudo, bun, git, gh, openssl, bubblewrap, claude
  ok  no other person has an account here; ports 8080-8082 free
  ok  Tailscale is up: the dashboard will be https://builder.example.ts.net:8450
Building the programs from this clone (commit 0cf6baf654), about 2 minutes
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

A new hub admits nothing for six minutes: it makes sure no older copy of
it still runs. The questions come meanwhile.
Repository to work on (owner/name): acme/app
GitHub access. Create two fine-grained tokens for acme/app at
https://github.com/settings/personal-access-tokens/new
  1. Reading:    Contents, Issues, Pull requests: Read-only
  2. Publishing: Contents, Issues, Pull requests: Read and write
Paste token 1 (hidden):
Paste token 2 (hidden):
  ok  both tokens read acme/app (token 2's writing shows at the first publish)
The agents' sign-in. In another terminal run: claude setup-token
Paste the token it shows (hidden):
  ok  acme/app is this hub's to work on; its clone is ready
This machine joins for acme/app, one agent at a time, no owner duties. Join? [Y/n]
Waiting for the six minutes to end (2:41 left)
  ok  alice@example.com (your Tailscale login) may open the dashboard
  ok  this machine joined: code 7KQ-2M, keys sha256:a1…07 and sha256:9e…c4
  ok  the agents' service started

Jig is running.
  Dashboard   https://builder.example.ts.net:8450 on your phone or another
              computer of your tailnet; this machine itself is refused
  Start work  open an issue there and choose Dispatch
  Changes     without webhooks Jig reads issues every 5 minutes, its own pull
              requests every 90 seconds and other pull requests every hour
  Again       run the same command: it finishes what is missing
```

Defaults: one agent, the model and limits the [host guide](../packages/hub/README.md#run-work-on-a-host)
recommends. Codex signs in by device login as `jig-agents` instead. A run
without a terminal takes answers as options and secrets as files. A Claude
token cannot be checked without running work: the first issue checks it.

## The steps, and what running again does

`sudo` runs only system programs (`useradd`, `install`, `loginctl`,
`systemctl`, `tailscale`); the hub's and the agents' commands run as their own
accounts from the root-owned copy. Each step looks at the machine first and
acts only on what is missing, so a run stopped anywhere is finished by the
next run. Accounts carry a marker in their description; an account, file or
unit of the same name without it stops the run, and nothing is overwritten.

| Step, as the guide does it | Stopped in the middle, running again |
| --- | --- |
| Checks | Change nothing; run again after the fix. |
| Build in the clone | Builds into a fresh folder again; a half folder is removed. |
| Accounts `jig-hub`, `jig-agents`, lingering | Present with the marker: kept. |
| Copy to `/opt/jig/<commit>` | Copied to a temporary name and renamed; a leftover temporary is removed. A run from another commit stops: upgrading is a later step. |
| Key, front secret, webhook secret | Made in place once; never replaced. |
| `hub.json` (root-owned), `provision` | Written whole and renamed; `provision` makes only what is missing. |
| Hub and front units, Tailscale Serve | Enabled again; a later start keeps the end of the six minutes. |
| Tokens and agent sign-in to files | Kept when present and still reading the repository; asked again otherwise. |
| Source in `hub.json`, restart, `bind-source` | A second `bind` changes nothing. |
| `jig-agents`: `jig install`, `gh`, clone, `host.json`, `publisher.json`, `agent.env` | Clone made under a temporary name; files written whole. |
| After the wait: `allow` | Grants the same scope again. |
| `join`, then `approve` once `joins` shows that code with the confirmed scope and both printed fingerprints | Enrolled and not expired: skipped. A host in `hosts` under this machine's label that the dispatcher does not hold (approved, never redeemed) is revoked; then it joins again. An expired enrollment cannot be cleared today (`leave` needs a valid credential): renew in time. |
| Renewal: host key and grants last 90 days | In the last 14 days a run does `rotate`, `grant` and `allow` again; the end screen and each run print the date. A timer is later. |
| The dispatcher's printed `unit` | Enabled again. |

The grant is the front guide's: `work.read`, `work.operate`, `health.read`,
`fleetScope: all`, for the login Tailscale reports for this machine's user.
The machine joins without `--owner-eligible` ([decision 4](#decisions-for-the-owner)).

## Secrets

The account that runs the command is trusted for the install: it types the
`sudo` password, so it could do anything the command does. No secret passes
through `sudo`'s input or a command line, so `sudo`'s input recording sees
none. A pasted secret goes to a `0600` file in a new `0700` folder of the
person's runtime directory (memory, not disk), `sudo install` copies it by
path to its owner, and the folder is deleted; the next run deletes a leftover
first. Agents run in bubblewrap without the network and without the accounts'
files ([isolation](../packages/README.md#the-agents-isolation)).

| Secret | Held by | How it travels | Who could read it |
| --- | --- | --- | --- |
| Release signing key | The person, `0600`, for later runs | Made in place by the build | The person's account, root |
| Hub signing key | `jig-hub`, `0600` | Made in place by `openssl` as `jig-hub` | `jig-hub`, root |
| Front secret, unused webhook secret | `jig-hub`, `0600` | Made in place | `jig-hub` (hub and front), root |
| GitHub read token | `jig-hub` (source token file), `jig-agents` (`gh`, clone fetch) | Paste, runtime file, `sudo install`; `gh` reads the file inside the account | The person's account during the install, both accounts, root |
| GitHub publish token | `jig-agents`, `publisher.json`'s `tokenFile` | Same | The person's account during the install, `jig-agents`, root; not the hub, not the agents |
| Claude setup token | `jig-agents`, `agent.env` `0600`, which the unit reads into the dispatcher's environment, as today | Printed in the person's terminal, then as above | The person, `jig-agents`, root, and the agent it signs in |
| Codex sign-in | `jig-agents`, `CODEX_HOME` `0700` | Device login as `jig-agents` | `jig-agents`, root, the agent |
| Host keys | `jig-agents`, `~/.jig/dispatcher` | Made by `join` in place | `jig-agents`, root |

## Listeners

| Listener | Who can reach it | What they get |
| --- | --- | --- |
| Tailscale Serve, HTTPS 8450 | Devices of the person's tailnet | The dashboard for the granted login; `403` for this machine, tagged devices and unknown ones |
| Front socket in `jig-hub`'s runtime directory | `jig-hub`, root (Serve) | The dashboard as the login Serve names |
| Hub `feed`, 127.0.0.1:8082 | Local accounts; not the agents | Nothing without the front secret or a viewer token. While the hub is stopped a local program could take the port and receive the front secret: hence no other person's account, which leaves the person's and `jig-agents`' own programs (held ports, later, close it) |
| Hub `host`, 127.0.0.1:8081 | Local accounts; not the agents | Signed calls need an enrolled key. The challenge routes are open: a local process can start a join, which nobody approves, or spend their quota (availability only) |
| Hub `webhooks`, 127.0.0.1:8080 | Local accounts; not the agents | A refusal without the random secret |
| Admin socket beside the database | `jig-hub`, root | Every server command |

## Pull requests, in order

Each is one session. None changes the hub, the dispatcher or the front.

0. **ADR-0016: the hub's own account on a one-person machine** (docs, S; only
   if decision 1 is yes). Done when the ADR names that case and its limits.
1. **The programs from a clone** (S). `tools/hub-install/build.ts` builds hub,
   app, dispatcher and front with their digests and a harness release signed
   by a key made for this machine, into one new folder. Done when
   `tools/packages/hub-install-build.test.ts` builds one commit twice with
   equal digests, `jig install` accepts the harness folder and `provision`
   accepts the digests.
2. **Accounts and a running hub** (M). Checks, accounts, copy, key and
   secrets, `hub.json`, `provision`, hub and front units, Tailscale Serve.
   Done when `tools/packages/hub-install-hub.test.ts`, on a virtual machine,
   sees `/ready` answer 200 and the front answer a login, and a run killed after each step
   and run again leaves the same files as one run.
3. **The six minutes** (M). Questions, secrets to files, source and
   `bind-source`, the agents' account with `jig install`, `gh`, clone and its
   three files. Done when `tools/packages/hub-install-agents.test.ts` sees the
   binding `served`, and a scan with `sudo`'s input recording on finds no
   secret value in journals, process arguments, recordings or other files.
4. **Grant, enrollment and the agents' service: a working install** (M). Done
   when `tools/packages/hub-install-clean-machine.test.ts`, a new CI job on a
   fresh GitHub-hosted Linux virtual machine, installs from the checkout with
   the loopback forge (`tools/packages/first-run-forge.ts`), a scripted agent and requests
   to the front's socket with the login header Serve adds; a dispatch through
   the front ends in one draft pull request, without owner duties; a second
   run changes nothing.

## Later steps

Each with its own design or ADR, when someone needs it: signing in at the
machine itself without Tailscale; ports held by systemd; a sandboxed system
service or a container instead of the own account, with an ADR and boundary
tests; webhooks optional and added later; a stored pull request closed or
merged elsewhere without a webhook stays open (a fault of the hub today, its
own fix); skipping the wait for a brand-new hub; upgrade, which needs the
database to accept a new manifest; uninstall; a published hub release; more
machines; macOS; clearing an expired enrollment after revocation.

## Decisions for the owner

1. **Run the hub without a container in the first version.** *Question:* the
   rules say the hub runs in a container on a machine where agents also work;
   no container for it exists yet. May the first version run the hub as the
   live hub runs, as a background service, but under an account of its own
   that the agents cannot read? *Recommended: yes*, and write that exception
   into the rule first. *The other answer costs* building, testing and
   publishing a container image and asking every user to install a container
   program, before anyone can install.
2. **Open the dashboard through Tailscale only, from another device.**
   *Question:* the one sign-in that works today goes through Tailscale and
   refuses the machine the hub runs on. Is it acceptable that the first
   version needs Tailscale and a phone or second computer? *Recommended: yes.*
   *The other answer costs* a new way to sign in at the machine itself, the
   part both independent readings found unsound, designed and built first.
3. **Install from a copy of the source, built on the machine.** *Question:*
   nothing of the hub is published and releases are paused. May the first
   version build the programs from a clone, as the live hub does? *Recommended:
   yes*; a published release follows when releases resume. *The other answer
   costs* resuming releases and publishing hub programs and their signing key
   before the first install.
4. **Leave out the owner's duties at install.** *Question:* a machine can also
   do the owner's chores (notices, labels, board changes) when the hub allows
   it. Should the install allow that? *Recommended: no*; one command adds it
   later. *The other answer* gives the machine more power than starting work
   needs; leaving it out means repositories that rely on those chores wait
   for them until it is added.
