Release `0.500.0` separates the Jig plugin from the `jig` program so skill instructions and local tools have their own versions. The plugin now holds skill instructions, review checklists, hooks, and a launcher, and it needs the separate `jig` program to run its scripts. A hub is an optional team server that coordinates managed repositories (repositories that a team has handed to it) and runs agents on enrolled machines. If you upgrade from `0.442.6` without installing `jig`, skills stop and ask for `jig`, and old plugin `jig` commands stop working.

#### New

- **Smaller plugin updates**. Skill scripts and background jobs now live in `jig`, so an update of the plugin brings texts, checklists, and hooks.
- **Close an epic once its main promise works**. `/jig:accept-epic` rejects an epic only when its core goal fails and files smaller gaps as follow-up issues.
- **Drive a pull request locally with no hub or scheduler**. `/jig:drive-pr` adds `drive-local`, a foreground loop that runs conflict repair, CI repair, and review rounds with your own `git` and `gh` credentials.
- **Let an agent close review threads it opened itself**. `/jig:resolve-review-comments` keeps local receipts for agent-opened threads and resolves them after a verified commit and test prove the change.
- **Keep merged issues open while manual operator steps remain**. Issues with unticked operator steps move to `ops_pending` instead of closing after merge.
- **File issues in a hub-managed repository**. In a local session, `/jig:file-issue` files issues and epics directly instead of handing drafts to a person. A person still starts the work from the hub.
- **Opt a manual drive into targeted local checks**. Pass `--targeted-checks` to `/jig:drive-pr` so a drive you start by hand runs fast area checks and targeted tests on each round.

#### What breaks, and what to do

The `jig` release lists the same changes from its side; you need to act only once.

- **If you use Windows**, `jig` does not start there in this release, so skills that run scripts stop working. Stay on `v0.442.6`.
- **If your repositories are on GitHub Enterprise Server**, `jig` refuses to publish there. Stay on `v0.442.6`.
- **If you use Jig in an organization without a hub, in another person's repository, or in your own fork of one**, `jig` refuses issues, comments, and `jig run`. It also refuses pushes made while `/jig:drive-pr` works on a pull request. An organization needs a [registry](https://github.com/jig-harness/jig/blob/main/packages/README.md#without-a-hub) saying no hub manages the repository. Without one, stay on `v0.442.6`. In another person's repository, stay on `v0.442.6`.
- **If a repository uses Linear, Jira, or a GitHub project board without a hub**, `jig` can read the tracker but refuses to write to it. `/jig:do-item` stops when it claims the issue, and drives and `jig run` are refused. Stay on `v0.442.6`.
- **To stay on `v0.442.6`**, remove the marketplace first if Jig is already installed. Claude Code: `claude plugin marketplace remove jig --scope user`, then `claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#v0.442.6`. Codex: `codex plugin marketplace remove jig`, then `codex plugin marketplace add https://github.com/jig-harness/jig.git --ref v0.442.6` and `codex plugin add jig@jig`.
- **If you upgrade from `0.442.6`**, the plugin no longer ships any skill `scripts/` folders or the built-in `jig` command. Install `jig` with `[[install command]]` and run `jig doctor`. If you decide against `jig`, remove `~/.local/bin/jig`, your `jig-gc` timer, and the `codex-turn-budget-guard.ts` entry in `$CODEX_HOME/hooks.json`.
- **If you use Jig locally on your own GitHub account without a hub**, list it under `ownersWithoutRegistry` in `~/.jig/harness/registries.json` and use your own classic token with the whole `repo` scope. The refusal prints the entry to add (see [without a hub](https://github.com/jig-harness/jig/blob/main/packages/README.md#without-a-hub)). If an owner has a hub registry, list it under `registries` in that same file.
- **If you run the old `0.442.6` dispatcher, dashboard, or plugin hub**, those local services are gone. That removes `jig dispatch`, its dashboard, `jig send`, `jig ask`, `jig worker`, the plugin's `jig hub`, `/jig:steward`, `/jig:capacity`, and `/jig:operator`. Stay on `v0.442.6` with the commands above, or uninstall on `v0.442.6` first. Run `jig uninstall dispatch --machine --yes`, `jig dispatch dashboard --uninstall --yes`, and `jig uninstall hub --machine --yes`, then disable any Tailscale route with `tailscale serve --https=<port> off`.
- **If your issue tracker's 'open in coding agent' button runs Jig's workspace launcher**, it is gone. Keep that checkout on `v0.442.6`, or remove the button and start with `/jig:do-item`.
- **If your hooks, CI jobs, timers, or runbooks call plugin scripts or old `jig` commands**, update or remove the retired calls in the table below. Remove `upgrade:` in `~/.jig/jig.yaml`, and see the list below for every retired flag.

| Old call | New call |
| --- | --- |
| `skills/<name>/scripts/<script>` | `jig skill <skill> <script>` (or `packages/harness/src/skills/` from a Jig checkout in CI) |
| `jig install gc` | `jig gc install` |
| `jig upgrade --scheduled` | `jig gc --scheduled` |
| `jig dispatch marker` | `jig skill followup marker` |
| `jig worker` delegation | Native subagents |
| `jig run <component>`, old `--channel` and `--no-upgrade` flags, `drives.ts --report`, `claim --for`, `priorities shortlist`, `priorities review` | Remove from runbooks and timers |

- **If your clones lack a remote default branch or have several remotes**, issue claims refuse without a readable default branch or an explicit policy remote. Run `git remote set-head <remote> --auto` in clones without a remote `HEAD`, and run `git config --local jig.policyRemote <remote>` in multi-remote clones.

#### Changes that affect few setups

- **If your scripts read exit codes from `jig skill do-item tracker`**, refused well-formed requests now exit `3` instead of `2`. Update scripts and runbooks that treat exit `2` as a refusal to check exit `3`.
- **If you use `/jig:accept-epic` with `epic-sweep --settle-followups`**, `jig skill do-item epic-sweep --settle-followups` now closes the epic on one confirmation with no second acceptance review. Remove the second `/jig:accept-epic` step from runbooks, answer every proposal in the scope input, and stop using `--settle-followups` where the epic should stay open.
- **If a `drive-pr` drive stops because churn evidence was lost**, the drive pauses for inspection instead of guessing. Inspect recent rounds and run `jig skill drive-pr drive-state clear-churn-evidence-lost <PR>` in the checkout before re-arming.
- **If you copied the M4 deferral workflow or M5 and M7 reference gates**, M4's template now calls `bun jig/packages/harness/src/skills/do-item/issue-states.ts`, and copied M5 and M7 gates fail closed. Update your deferral workflow path, and copy `plugin/shared/adr-rule-fields.ts` with M5's shared helpers and YAML reader. Put single-line regexes like `'[0-9]'` in quotes, name the affected contract in inventory edits, and keep privileged checkouts on the base branch.
- **If you write a custom change-area resolver or check `comment-markers.md` schemas**, the change-areas library moved to `shared/change-areas/`, `comment-markers.md` moved to version 7, and [retired steward chapters](https://github.com/jig-harness/jig/blob/v0.442.6/plugin/protocol/README.md#chapters) are gone. Point resolver imports at `shared/change-areas/` and update published schema URLs from version 6 to version 7. Keep a local version 6 copy if you check unrestricted `preflight` records, and see the list below for retired chapters.
- **If you built `jig` from source before this release** and it refuses to start after `jig clients` or an unknown tool name, follow the [recovery steps](https://github.com/jig-harness/jig/blob/main/plugin/README.md#upgrade-when-the-installed-launcher-refuses). Running `jig clients rollback` does not solve this.
