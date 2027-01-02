# Build and install hub programs from a clone

Run this from a trusted Jig checkout on Linux as the person who owns the
checkout. Install the dependencies for the checked-out commit first. The
installer lists missing machine prerequisites and how to remedy them before
it builds programs, writes installation files or sets up accounts and services.

## Machine prerequisites

- Linux booted with systemd (`systemctl` and `loginctl`). Sign in as the
  checkout owner and close other people's sessions. The installer uses `sudo`
  for the protected install and its service-account access checks. The host's
  sudo policy still controls authentication, logging and any first-use marker.
- Git (`git`), GitHub CLI (`gh`), `openssl`, a copy command (`cp` with
  `--reflink=auto`), util-linux (`flock`, `runuser`, and `setpriv` at
  `/usr/bin/setpriv`), and the system `getent` and `useradd` tools. Install
  them with the system package manager.
- The checkout's `bun` version in a root-owned system location outside home
  directories. Run the installer with that Bun. It must be readable and
  executable by both `jig-hub` and `jig-agents`. The hub service's
  `ProtectHome` hides `/home`, `/root` and `/run/user`.
- Claude Code (`claude`) or Codex (`codex`). If you installed it in your
  home directory, reinstall it system-wide from the vendor's distribution,
  with a root-owned executable in a directory that `sudo` searches, such
  as `/usr/bin`. The agents' account must be able to read and execute
  the chosen CLI, Git and GitHub CLI. Use `--agent` to choose a particular
  tool. The installer's prompt offers the CLIs that passed the checks.
- Tailscale (`tailscale`), running and connected to the private network with
  a DNS name. Start `tailscaled` and connect with `tailscale up` if needed.
  HTTPS port 8450 must be free in Tailscale Serve or already routed privately
  to the installer's front socket, with Funnel off.
- A clean install needs free loopback ports 8080 and 8081, and no conflicting
  service accounts, home directories, configuration, install markers or
  systemd files. Wait for any other installer to finish. For a repeat install,
  keep the installer-owned files and use the same commit.
- The distribution's bubblewrap at `/usr/bin/bwrap`. It must be able to create
  the agent's isolation, including its user namespace.

The access check uses the service account's local user and primary group when
it exists. Before a first install it uses 65534 as both the user and group
number, with no supplementary groups. This checks access without creating
an account. Access granted to a particular user or group, such as a file
access control list, can only be verified once the account exists. The check tests
read and execute permissions without starting Bun, Git, GitHub CLI or an
agent CLI under those identities.

The installer also starts bubblewrap once to try the agent's isolation. It does
so as `jig-agents` when that account exists, with the groups and limits the
machine sets for it. Before a first install it can only try it as you, and says
so. After it has made the accounts it starts the user manager of `jig-agents`,
waits until it runs, and tries again as `jig-agents`. If either fails, it stops
before it starts a Jig service. The accounts and the installed programs stay.
Correct what it names, then run the same command again.

If `sudo` still remembers your sign-in, these checks use it and ask for no
password.

### When bubblewrap cannot start the isolation

On Ubuntu 24.04, AppArmor or another host policy can deny the user namespace
that bubblewrap needs. Container runtimes can also deny namespace creation.
Ask the machine owner to check the applicable policy and retest the installer
after an authorized change. The owner can choose a distribution-supported
AppArmor profile for `/usr/bin/bwrap`. It changes what any invocation of that
executable can do, including invocations outside Jig. Prefer a profile that
confines the programs bubblewrap starts, where the distribution supplies one.
A kernel setting that relaxes the user-namespace restriction applies across
the host and changes what unrelated programs can do. The [Ubuntu 24.04
release notes](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions)
describe the scope of these settings.

On Ubuntu 24.04, the machine owner can choose Ubuntu's
`bwrap-userns-restrict` profile for `/usr/bin/bwrap`. It allows bubblewrap to
create a user namespace and confines the programs it starts. The
`apparmor-profiles` package calls its profiles experimental. Download and
extract the package to load only the bubblewrap profile and leave the
package's other experimental profiles inactive. If the owner chooses this
remedy, run the following and then retry the installer.

```sh
sudo apt-get update
(
  set -e
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  apt-get download apparmor-profiles
  dpkg-deb --extract apparmor-profiles_*.deb .
  sudo install -m 0644 usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
  sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
)
```

## Run the installer

```sh
bun install --frozen-lockfile
bun run generate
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
and signed standalone harness release. The commands printed during agent
setup use the full path of the compiled harness in that directory.

Run the same command after an interruption. It clears unfinished staging
directories, keeps a completed installation of the same commit, and
refuses to replace an installation from a different commit. The installer
then prepares the selected agent for the repository you name.

## Run it again

Run the same command again at any time. It tests what the earlier run saved and
asks only for what is missing or what GitHub refuses. With nothing missing it
asks nothing, and a script or a run in the background goes through:

```text
From an earlier run, tested at GitHub now:
  ok  Hub read token: works until 1 April 2027
  ok  Dispatcher read token: works until 1 April 2027
  ok  Publishing token: works until 1 April 2027
  ok  Claude Code sign-in: saved. Not tested, because a test uses your account. Its end is not known here. --agent-token-file replaces it
Nothing is missing, so there is no question.
```

The test runs as root, because the files are private to the Hub's and the
agents' accounts. It sends each token to GitHub only. It tells the rest of the
installer whether a token works, is missing or is refused, and its last day,
and never shows a token.

| What the installer finds | What it does |
| --- | --- |
| GitHub takes the token | Keeps it. A token that you give with an option does not replace it: delete the old one at GitHub first. |
| GitHub refuses it (401), because it has ended or was deleted | Asks for a new one, or takes the one from the option. The new one must reach the same repository, by GitHub's own number for it. |
| The file is missing | Asks for the token. |
| GitHub gives no answer, or 403, 404, 5xx | Stops and changes no token. Try again later, or look at the token's rights at GitHub. |
| The repository was renamed or has another owner | Stops and changes no token. The Hub knows the repository by its old name. |
| A file has another owner or mode, or is a link | Stops, names the file and sends no token to GitHub. |
| Two saved tokens are the same | Stops and names both. Delete one of the files, and the next run asks for that token. |
| A Claude sign-in is saved | Keeps it and never asks. It cannot tell whether the sign-in still works. Replace it with `--agent-token-file <file>`. |
| The Codex sign-in has ended | Starts the device login again. |

Two questions stay open after a no, and each run on a terminal asks them again:

| The run asks | As long as |
| --- | --- |
| whether the dashboard is for you | nobody has access to it with this machine's Tailscale login |
| whether this machine joins | this machine has no saved key for the Hub |

In the background, a run stops at such a question. In a script without a
terminal it asks nothing, and says what it left out. Once the machine has a key,
no run asks whether it joins, also when its time at the Hub is over or somebody
ended it there: the last step then says so.

Each secret is replaced whole. When a run is stopped in between, each file holds
the old secret or the new one, and the next run tests all of them again. An
answer counts only when you type it after its question.

The Hub and the publisher read a new GitHub token at their next use of it. A
service for the agents reads a new Claude sign-in only when it starts, so
restart one that runs already.

## Who may open the dashboard

After the questions about the repository, the installer names the Tailscale
login of this machine and asks whether that is you. No is the default, because
a colleague may have signed the machine in. Without a terminal, say it with
`--dashboard-login <name>`, which must be the login that Tailscale gives for
this machine. A machine with a tag in Tailscale belongs to no person, so nobody
gets access there.

After a yes, the last step asks the Hub for access for this login, and waits
for the rest of the Hub's first six minutes. The login then may, for 90 days:

- see the work of this one repository, and start, stop and answer it
  (`work.read`, `work.operate`);
- see all machines of this Hub and how it is doing (`health.read`, with the
  whole fleet).

It may not merge. The installer makes no token for it, but the person can make
one in the dashboard, with these rights or fewer, for up to 24 hours. Access
counts on every other device that is signed in to Tailscale with this login, so
whoever holds such a device unlocked has it too. This machine itself is refused,
because Tailscale can't tell its accounts apart. Nobody else gets in: the
dashboard tells them that they have no access.

A new Hub gives nothing out in its first six minutes, so that what an earlier
Hub may have given out has ended by then. You may close the terminal during the
wait. The step then stops, and nobody has access yet. Run the same command and
answer again, and it goes on.

After a no, or without a terminal and the option, nobody gets access. The
installer goes on, and prints the command that gives it later.

The step gives access once. Each run says until when it lasts, and from 14 days
before the end also how many days are left. It never renews access, replaces
rights that differ from these, or gives revoked access back. Do that with the
Hub's own commands, from the machine owner's shell:

```sh
cd /
hub() {
  sudo -u jig-hub -H "$(bun -p process.execPath)" --no-env-file --no-install \
    /opt/jig/<commit>/hub/main.js "$@"
}
hub viewers /etc/jig/hub.json
```

**Take access back.** It ends at once, with every session and token under it:

```sh
hub revoke /etc/jig/hub.json viewer front:alice@example.com
```

**Renew it, change it, or give it back after that.** `allow` replaces everything
this person has with what the file says, for 90 days from now. Look at `viewers`
first, and keep in the file what should stay:

```sh
sudo install -m 644 /dev/stdin /etc/jig/viewer.json <<'JSON'
{
  "capabilities": ["work.read", "work.operate", "health.read"],
  "repositories": ["acme/app"],
  "fleetScope": "all"
}
JSON
hub allow /etc/jig/hub.json front:alice@example.com --scope /etc/jig/viewer.json
```

[Let a viewer in](../../packages/hub/README.md#let-a-viewer-in) has every right
that the file can name.

## Let this machine join

The Hub gives work only to machines that it knows. After the question about the
dashboard, the installer asks whether this machine joins for your repository.
No is the default, and what you typed before the question appeared doesn't
count. Without a terminal, say it with `--join <owner/name>`, which must be the
installer's repository.

After a yes, the last step waits for the rest of the Hub's first six minutes.
Then the agents' account asks the Hub to join, and the step shows the code and
the fingerprints of the machine's two keys. It approves this one join, and only
when the Hub holds the same code, the same two fingerprints and the same terms:
this one repository, one agent at a time, without the
[owner's chores](#owners-chores-on-an-installed-single-machine-host). This lasts
90 days. It never approves a join that somebody else started.

**Joining starts nothing.** No service runs for the agents yet, so the machine
takes no work.

This installation is for one machine. If another one is active at this Hub, the
step names it, prints the command that ends it, and stops. It ends only what an
earlier run of its own left behind.

You may stop the step at any time, and the join stops with it. Run the same
command again, and say yes if it asks. `/etc/jig/join.json`, which only root can
read, says what the stopped run had asked for. The next run ends that at the Hub
and joins again, or finishes when this machine had already saved its key. Once
the machine has joined, each run only looks, and says until when it lasts. It
doesn't renew the 90 days.

After a no, or without a terminal and the option, this machine doesn't join. The
installer goes on, and prints the command that lets it join later. The next run
on a terminal asks again.

**Take it back.** With `hub` from the section above, look for the machine's ID
and end it. The Hub then gives it nothing more, and a later run of the
installer leaves it so:

```sh
hub hosts /etc/jig/hub.json
hub revoke /etc/jig/hub.json host <ID>
```

To let it join after that, or after the 90 days, run the command that the
installer prints, which deletes the machine's old key. Then run the installer
again and say yes.

**If the Hub does not confirm the key,** the step says what went wrong,
deletes nothing and stops. Look at `hub hosts /etc/jig/hub.json` first: while it
lists this machine as active, its key is good, so keep it. Only if you set the
Hub up anew and it doesn't list this machine, delete the old key and run the
installer again. If another machine has joined the new Hub by then, end that one
first.

```sh
cd / && sudo -u jig-agents -H rm -- /var/lib/jig-agents/.jig/dispatcher/hub.json
```

## Repositories that install packages

If workspace setup creates directories such as `node_modules`, the machine
owner needs to allow them before the Hub offers work. Each named directory
applies to **every repository** using this machine's agents. A later run of the
installer keeps the list while the harness passes its own check: its bytes,
signature, owner, mode and links, the plugin and the agent tool. The clone and
the agents' two settings files must be there as well. Otherwise, for example
after an update of Claude Code, it installs the harness again, empties the list
and reports the names it removed. The `jig` command and the jobs beside the
harness are brought up to date on each run.

From the machine owner's shell, open a shell as the agents' account.

```sh
sudo -u jig-agents -H /bin/sh
```

Run the dependency command printed during agent setup. It changes to the
agents' private dispatcher directory and runs the compiled harness by its
full path with the release, trust key, Git, GitHub CLI, Bun and selected agent.
Replace `<name>` with the folder name, such as `node_modules`, and add a
`--dependencies=<name>` option for each additional name. Repeat this step
when a run says that it removed the names. See
[The workspace of an attempt](../../packages/hub/README.md#the-workspace-of-an-attempt).

## Harness clean-up

The installer reports the scheduler it finds for the agents' account and
whether the harness refreshed, skipped or could not refresh the `jig-gc` and
`jig-clients` jobs. It refreshes existing jobs. `jig-clients` schedules agent
client update checks.

Without a working `jig-gc` job, scheduled harness collection does not run.
The dispatcher still cleans up eligible attempt folders after the Hub marks
them safe to prune. A repository with no `gc.kinds` declares no repository
collection kinds, even when registered with the job.

If `jig-gc` is missing or could not refresh, make sure the agents' account
has a working user systemd manager or a running cron service with `crontab`.
The repository must have `.config/jig.yaml` committed on its default branch
first. A working job can still need a registration for this clone. If Jig
reports that the job belongs to another Jig home, ask the machine owner to
resolve which home should own the job first.
In the agents' shell above, run the printed `gc install --yes --repo` command.
It names the installed harness and the agents' clone by full path. The
command registers the clone and writes the job. See
[the standalone harness guide](../../packages/README.md#the-standalone-harness).

## Sign in with your company

`--oidc-file <file>` lets people sign in with the
[company's identity provider](../../packages/hub/README.md#people-of-the-companys-identity-provider),
beside the private network's own way in, which the owner keeps. For Okta setup
and the values to collect, see [Connect Okta](../../docs/runbooks/connect-okta.md).
The file is JSON
and holds the hub's `oidc` settings. Its `clientSecretFile` is the absolute path
of a file with the client secret alone, mode `0600`, readable by you.

```sh
bun --no-env-file tools/hub-install/main.ts --key "$HOME/.jig-hub-install/release.key" \
  --oidc-file "$HOME/.jig-hub-install/oidc.json"
```

The installer checks the settings before it builds. It copies the secret to a
file that only the hub's account can read, sets `authMode` to `both`, adds the
`auth` listener on a private socket, tells the front about it, and restarts both.
Delete your copy of the secret afterwards.

With `--oidc-file` and none of the options for a repository, its tokens or an
agent, the installer ends there with exit code 0 and says what is left. It needs
no terminal then. On a hub that has no repository yet, run it again without
`--oidc-file`: it asks for one, and the sign-in stays on.

The option also works on an installation of the same commit that has no company
sign-in yet: everything else in its settings stays. A later run without the
option keeps the sign-in. Name the file again to replace the secret or to finish
an interrupted run. Other changes, such as another group, go into the hub's
`/etc/jig/hub.json`, followed by a restart; the option refuses settings that
differ from those there.

Check the result, before and after the first person signs in:

```sh
sudo "$(bun -p process.execPath)" --no-env-file tools/hub-install/doctor.ts \
  --installed "/opt/jig/$(git rev-parse HEAD)"
```

It runs the hub's own
[`doctor`](../../packages/hub/README.md#people-of-the-companys-identity-provider)
as the hub's account and adds a `host name` line. A browser sends the cookie of a
signed-in person to every port of the dashboard's host name, so Tailscale Serve
should have only the front there, on one port. The check reads Serve's own
status. It does not see a program that listens on the machine's address by
itself.

Before the first sign-in, a `warn` at `groups` is expected. One at `people` is
not: the sign-in is on and lets nobody in, or the running hub is older than this
check, and the line says what to do. Then let one person of
each group sign in, from their own device. Each must see their own repositories
and no others, and you must still come in as before, without signing in.

### Turn company sign-in off

The installer only turns it on. Off takes a change of both settings files, a
restart, and the secret's file. Everybody who signed in is out from the restart
on. This needs `jq`:

```sh
work="$(mktemp -d)"
jq '.authMode = "front" | del(.oidc, .listeners.auth)' /etc/jig/hub.json > "$work/hub.json" &&
  jq 'del(.hubAuthSocketPath)' /etc/jig/front.json > "$work/front.json" &&
  sudo install -m 644 "$work/hub.json" "$work/front.json" /etc/jig/ &&
  sudo systemctl restart jig-hub.service &&
  sudo systemctl restart jig-front.service
```

It is off when all four of these hold. The first two are about the hub, and the
last two about the front, so neither pair is enough alone:

1. `doctor`, as above, prints one line: `warn settings: This Hub has no oidc
   settings: nobody signs in here.` It read only `/etc/jig/hub.json`, and says
   the same while the running hub still has the old settings.
2. Both services run, and started after you changed the files:

   ```sh
   systemctl show jig-hub.service jig-front.service -p Id -p ActiveState -p ActiveEnterTimestamp
   ```

3. You still come in as before, and the account page no longer offers "Sign in
   with your company". When you do not come in, the hub may not have started, and
   then it has ended nothing yet: see the table below.
4. Somebody who was signed in reloads the page and is told that they have no
   access, unless you also allowed them by their name in the private network.

Then delete the secret, and remove the application at the provider if it is not
needed again:

```sh
sudo rm /var/lib/jig-hub/oidc-client-secret
```

[What stays, and which tokens go on](../../packages/hub/README.md#turn-company-sign-in-off).
With Okta, [Connect Okta](../../docs/runbooks/connect-okta.md#switch-okta-sign-in-off)
also has the steps on Okta's side and what to check before you begin.
A later run of the installer leaves it off. `--oidc-file` turns it on again, and
everybody signs in anew.

### When company sign-in goes wrong

| What you see | What it means, and what to do |
| --- | --- |
| The installer refuses the file | Nothing has changed. It names the field or the file: correct it and run it again. |
| `The hub has other oidc settings already` | Change `/etc/jig/hub.json` itself and restart the hub. |
| `Existing hub configuration does not match this installation` | Something that the installer owns was changed by hand, such as a database moved to PostgreSQL. Turn sign-in on by hand, as the [front's guide](../../packages/front/README.md#sign-in-with-your-company) says. Turning it off works as above. |
| Nobody comes in after a change by hand, you neither | The hub does not start. `sudo journalctl -u jig-hub.service` ends with `invalid-configuration`, or with `insecure-secret-file` when the secret's file is not private. Run `doctor`: its `settings` line says what is wrong with `oidc`. When you took `oidc` out, it cannot see the rest: `listeners.auth` must be out too, and `authMode` must be `"front"`. Correct it and restart the hub. Until it starts, nobody's session has ended. |
| "Nobody can sign in at the moment" | The provider gives no answer. Whoever is signed in can go on, also after a restart of the hub. Wait, or turn it off. |
| "This Hub could not check the answer", and `client-refused` in the log | The secret was changed at the provider. `doctor` cannot see that. Run the installer with `--oidc-file` and the new secret. People stay signed in. |
| The page still offers the sign-in after turning it off, and it leads to an error | `/etc/jig/front.json` still has `hubAuthSocketPath`. The installer does not take it out. Remove it and restart the front. |

## Read issues from Jira Cloud

> The Hub is not ready for this yet. Do not run `on` against a Hub that people
> use before [#5412](https://github.com/jig-harness/jig/issues/5412) is closed.

`jira.ts` sets up what [Signing in to
Jira](../../packages/hub/README.md#signing-in-to-jira) describes, for the app
that only reads, on a machine that this installer set up and that serves a
GitHub repository. Make the account and the app as step 1 there says. Then write
the settings as JSON, with the app's secret alone in a private file (`0600`):

```json
{
  "clientId": "<the app's client ID>",
  "clientSecretFile": "/root/jira-client-secret",
  "cloudId": "<the site's cloud ID>",
  "site": "https://example.atlassian.net",
  "callsPerHour": 600,
  "projects": { "10000": { "key": "ABC", "repositoryId": "<GitHub's number>" } }
}
```

```sh
sudo "$(bun -p process.execPath)" --no-env-file tools/hub-install/jira.ts on \
  --jira-file /root/jira.json --person alice@example.com
```

`on` makes the folder of the sign-in with its rights and copies the secret there,
writes `/etc/jig/jira-read.json` and the units `jig-renew-jira@read.service` and
`.timer`, and asks for the consent. With `--person`, your name at the front, the
browser comes back through the front, if it runs on another device. Without
`--person`, or with a browser on this machine, you paste the address. Only when
the account was taken does it start the timer, add `sources.jira` to
`/etc/jig/hub.json`, restart the hub and bind the projects. When the consent or
a check is refused, the hub's settings stay as they were. Delete the file with
the secret afterwards.

Run `on` again after a stop, or, without `--jira-file`, when the consent has
ended. It refuses settings that differ from those that stand: to change them,
run `off`, then `on`. Run `off` first as well when a file of the sign-in may have
been stolen.

A new secret of the same app goes in with `on --jira-file` too. When it differs
from the one that is here, `on` asks for the consent again, as the same account,
and puts the new secret in place only once Atlassian has taken it. Until then,
and when it is refused, the one before stays.

**Another account** takes over with a command of its own. Make an app of that
account, write its client ID and secret into the settings, and name the account
that the hub has now:

```sh
sudo "$(bun -p process.execPath)" --no-env-file tools/hub-install/jira.ts \
  change-account --jira-file /root/jira.json --from <account ID>
```

The hub reads on as the old account until the new one is taken, and after a
change that was refused. After a stop, run the same command again: once the new
account's sign-in is kept, it takes no other before that change is finished, and
it keeps the secret that the account signed in with. It succeeds only when the
sign-in renews. Nothing checks here that no claim is open: a claim of the old
account cannot be taken back as the new one, so take `pickupLabel` out and let
the work on the site's issues end first. A sign-in of a write app is not
changed by this.

`off` stops the renewal, deletes the folder with its secrets, ends the bindings,
takes Jira out of the hub's settings and restarts it. It ends a binding also
while the hub does not serve it, as after a restore that nobody has confirmed.
With the hub down, or when the hub keeps a binding because its work is still
open, it deletes the secrets, says what is left and fails, and the hub's settings
keep Jira: settle that, and run it again.
It also fails, and says so, when a folder of a `read` app that no settings name,
or a timer that somebody made by hand, is still there; it touches neither. It
cannot end the consent: remove the app under *Connected apps* in the Atlassian
account. Run `off` before you go back to an older release. If a dispatcher works
on Jira issues, first take `pickupLabel` out and let the open Jira work end. Then
take the `jira` section out of its `publisher.json`: an older dispatcher does not
start with it ([Claiming Jira issues](../../packages/hub/README.md#claiming-jira-issues)).

`doctor.ts`, as above, adds `jira` lines where Jira is set up: whether the
settings agree, the app's secret, the sign-in and the token are private, the
renewal runs, and how the sign-in stands, with the site, the account, since when, and the command that helps.

## Owner's chores on an installed single-machine host

A fresh install joins without `--owner-eligible`. The owner role, which the
owner's chores need (pull-request state labels, notices and board updates),
stays off until the installing person enables it with the repeatable
`owner-chores` command.

The Hub does not hand out the chores themselves yet: it offers no owner duty,
so no label, notice or board update is written under this lease. Enabling
prepares the host: it checks the credentials and lets the host hold the owner
lease of each opted-in repository.

Run the command from the trusted checkout as root:

```sh
sudo env HOME=/var/lib/jig-agents "$(bun -p process.execPath)" --no-env-file \
  tools/hub-install/owner-chores.ts enable \
  --installed /opt/jig/<commit> \
  --host-config /var/lib/jig-agents/host.json
```

In a clone where `bun run generate` never ran, the command says so and changes
nothing. Run that as the clone's owner, not as root.

Root is needed because the host's settings, the Hub's administration socket and
`/etc/jig` are private to other accounts. The command runs the Hub's program as
the Hub's account and Git as the owner of each clone. `HOME` names the agents'
account, whose `.jig/dispatcher` directory is the default for the host's
enrollment and `publisher.json`. Bun must be at a root-owned path that both
accounts can run, as for the installer.

`enable` fetches each clone's default branch and reads `.config/jig.yaml` there,
whatever the clone has checked out. A repository that cannot be read stops the
command. It then checks the credentials that the opted-in chores need and grants
`--owner-eligible`. The choice is recorded in `/etc/jig/owner-chores.json` (the
`etcDir` of the install layout) before the grant changes and confirmed after it.
If the command is cut short, `status` says so and `renew` completes the change.

A later renewal must repeat `--owner-eligible`: run the command with `renew` in
place of `enable`, with the same options, during the 90-day grant renewal. It
refuses when the record is about another host, or when the Hub has the owner
role on and there is no record. `disable` removes `--owner-eligible` and records
the opt-out; `status` shows the grant beside the recorded choice. `--publisher`
names another `publisher.json`; `--host` names the host when the Hub has several.

For the forge token, `enable` reads the token's `.permissions` record (written
beside a token renewed by the GitHub App). Without one it asks the forge for the
OAuth scopes of a classic token. The token is sent to `https://api.github.com`
only; for a GitHub Enterprise Server, name its API with
`--forge-api https://<host>/api/v3`. Rights that are missing or cannot be read
refuse the enable before the grant changes:

| Chore | `.config/jig.yaml` opt-in | Credential it needs |
| --- | --- | --- |
| Pull-request state labels | `dispatch.labels.enabled: true` | Forge token with Issues: write, Pull requests: write |
| Notices | `dispatch.notices_branch: <branch>` | Forge token with Issues: write, Pull requests: write, Contents: write |
| Board updates, GitHub labels | `issue_tracker.states` | Forge token with Issues: write |
| Board updates, GitHub Projects | `issue_tracker.github.states_from: project` and `issue_tracker.github.project` | Forge token with Projects: write (`project` scope) |
| Board updates, Linear | `issue_tracker.adapter: linear` and `issue_tracker.states` | An unexpired token in `publisher.json`'s `linear` section, for an organization with a team of this repository |
| Board updates, Jira | `issue_tracker.adapter: jira` and `issue_tracker.states` | None: the publisher holds no Jira credential, so `enable` refuses |

The host takes the owner lease of each repository that opts into a chore, renews
it every minute, and tries again with growing pauses when the Hub refuses or
does not answer. Ordinary work goes on meanwhile. After `enable`, a running host
asks again within five minutes. It looks at a repository that opts into nothing
every 30 minutes, and such a repository gets no owner lease.
