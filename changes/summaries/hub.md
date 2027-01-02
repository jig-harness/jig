Release `0.500.0` is the first public release of the Jig hub, a team server that coordinates managed repositories, runs a web dashboard, signs users in, and pulls tracker items. A hub manages a repository when the owner registry names that hub as its authority. The hub releases apart from the plugin and the separate `jig` program, so servers upgrade without changing every developer's machine. If you used `0.442.6`'s local plugin hub or are new to the hub, you start fresh because nothing migrates from `0.442.6`. Remove the old hub first, on `0.442.6`: `jig uninstall hub --machine --yes`.

#### New

- **Coordinate managed repositories and issue trackers from one server**. The hub holds authority over managed repositories and pulls work from GitHub, Linear, and Jira Cloud. It leases work to enrolled machines and guards draft publishing and dashboard merges.
- **Review decisions, tasks, and merges in the web dashboard**. Teams work from an Inbox with tabs for decisions, tasks, and merges, plus optional Web Push alerts. Work, Merge, and Health views show open work, machine capacity, account usage, and prompt caching.
- **Sign in with your organization's identity provider and team-scoped views**. Administrators can connect an OIDC provider, map identity groups to repository grants, and scope machine views by team.
- **Let agents open private topics, ask questions, and hand over tasks**. With a personal agent token, an agent can keep a private topic and ask up to five questions that you answer in the Inbox. It can also hand you tasks that close on your word.
- **Keep every decision durable across crashes and disk errors**. Every authorized decision lands in an append-only recovery log in SQLite or PostgreSQL before the hub commits its database. On SQLite you can take online integrity-checked backups and rehearse restores. Under a restarting service manager, the hub resumes once disk space returns.

#### What breaks, and what to do

- **If you are installing a new hub**, no earlier public hub release exists, so nothing breaks for a fresh setup. Install the hub with the [installer](https://github.com/jig-harness/jig/blob/main/tools/hub-install/README.md) on a Linux machine with systemd. Provision a new schema-14 database with `bun --no-env-file --no-install main.js provision hub.json` and run the hub under a service manager that restarts on failure (such as systemd `Restart=on-failure`). If you copy `hub.sqlite` or `recovery-log.sqlite` of a stopped hub by hand, copy the `-wal` file beside each one too. You can instead take a SQLite backup with `bun --no-env-file --no-install main.js backup hub.json <backup-path>`.

#### If you ran a pre-release hub built from a clone

- **If your scripts post questions through `inbox.post`**, `inbox.post` now refuses new messages of kind `question` with `invalid-request`. Switch those scripts to `jig decision ask` with a personal agent token.
- **If you upgrade a pre-release hub for agent topics**, a first topic blocks rollback to pre-schema-14 builds. An older sign-in proxy (`packages/front`) also causes the dashboard to revoke new agent tokens. Serve the schema-14 storage release and take a backup first, then update the sign-in proxy with the hub.
- **If you set up your hub before backups could be restored with `main.js restore`**, the PostgreSQL recovery log adds `recovery_run`, `recovery_record_run`, `authority_advance`, and an updated `recovery_advance_fence`. Provision a new PostgreSQL recovery log with the SQL files and grants in `packages/hub/README.md`. Provision a new hub database for it, and leave `generation` in `hub.json` unchanged after a restore.
- **If you roll back after a power-fail stop**, an earlier build can refuse the database as `restore-required`. Run the earlier release's `bun --no-env-file --no-install main.js restore hub.json` to recover every decision.
- **If you grant `teams.configure`**, earlier dashboards and `jig hub` builds refuse that permission. Update the dashboard and `jig hub` before granting `teams.configure`, and see the list below for rollback steps.
