# Security

How to report a vulnerability in Jig, and what Jig's tooling does with
your credentials.

## Reporting a vulnerability

Report it privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository (Security, then Report a vulnerability). Do not open a
public issue for it. You will get an answer within 3 working days, and the
fix ships as a plugin release with an advisory that credits you unless you
ask otherwise.

In scope: the plugin's skills and their scripts, Jig's own gates and tools,
the templates, and the website. Out of scope: a consumer repository's own
configuration values, and the third-party skills that
[plugin/RECOMMENDED-SKILLS.md](plugin/RECOMMENDED-SKILLS.md) points to,
which have their own maintainers.

## What runs with your credentials

Jig's skills run scripts on your machine, as you. A drive
([drive-pr](plugin/skills/drive-pr/README.md)) and an issue pickup
([do-item](plugin/skills/do-item/SKILL.md)) run unattended with the
GitHub login, the issue-tracker token and the push rights of the account
that started them. Commands a consumer names in its configuration, such as
a validation command or a reflection store
([plugin/EXTENDING.md](plugin/EXTENDING.md)), run the same way: Jig calls
what the configuration names, so the configuration is as sensitive as a
script.

Most machines install the plugin from a
[release channel](plugin/README.md#release-channels), not from `main`. Under
the maintainer's grant, an agent may merge a change to Jig after an
independent check of the exact head under
[ADR-0003](docs/adr/ADR-0003-a-person-merges.md#decision). A checker may
repair tests or wording and merge after checking the resulting head.
Changes to security, sign-in or authorization, the release process,
workflows, the licence, governance or the merge rules are reserved.
An agent may merge a reserved change only after the maintainer approves
that pull request at the checked head. In doubt, treat the change as
reserved. GitHub requires green checks and resolved review threads, not an
approving review. The dispatcher's
[delegated merge](docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
is a separate path, and its merge writes are currently closed. Every path
starts the same publishing sequence below; a merge alone does not update a
release channel.
Anything under `plugin/` from outside the maintainers is reviewed by a
maintainer before it ships. A machine that wants fewer surprises pins the
plugin to a release tag
([plugin/README.md](plugin/README.md#update-pin-or-remove)).

The plugin loads no package at run time: its scripts use Bun's built-ins and
the vendored code [NOTICE](NOTICE) lists. Jig's own repository installs its
development dependencies with install scripts off and under the policy in
`.config/supply-chain-policy.yaml`
([CONTRIBUTING.md § Jig's own supply chain](CONTRIBUTING.md#jigs-own-supply-chain)).

## Releases

After a plugin change merges, the release workflow writes and pushes a release
commit. Once that commit's gates pass, the workflow tags it `v<version>` on
`main` and moves the `latest` channel to that tag
([ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md)).
Maintainers promote a version to `stable` only after it has spent 72 hours on
`latest` with no open regression. A machine receives the version on its next
update after its channel moves; a version pin stays until a person moves it.
A marketplace that follows `main` instead receives each merge and release
commit directly, before the release commit's gates pass, and is for working on
Jig. The version in both plugin manifests and the tag always agree, and
[CHANGELOG.md](CHANGELOG.md) says what each release changed.
