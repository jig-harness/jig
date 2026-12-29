![Jig Harness](assets/brand/jig-frame.svg)

# Jig Harness

**Many changes at once, from issue to merge.**

Jig is a system for running many coding agents on a team's repositories. They
build, check and repair several changes at the same time. A person answers
their questions and decides when to merge.

You can install the part for your own session, a plugin for Claude Code and
Codex. The server that hands work to many machines has no public release.

Jig consists of the rules the agents follow, the step-by-step procedures they
run, the checks their work must pass and a server that can hand out the work.
Together they are a [harness](GLOSSARY.md): it carries each change from pickup
to merge and keeps what a session learned for the next one.

Jig Harness, Jig for short, takes its name from the workshop: a jig holds
the work and guides the tool so every cut comes out the same. Jig does that
for agents with checks every change must pass,
called [gates](GLOSSARY.md#quality-gate), and instructions an agent loads for one job,
called [skills](GLOSSARY.md). Each practice is written as a rule that names no
tool, with a mapping to the tools you use. You adopt it one module at a time.

## How a team runs it

A team starts its agents by hand, or lets a server hand out the work.

- **In your session.** You start an agent on your own machine. It follows the
  rules your team keeps in the repository, so every colleague's agent works the
  same way. It builds the change and works through review. No server runs.
- **With a hub.** A server your team runs hands out the work for one repository
  or several, on one [machine](GLOSSARY.md#machine) or many. It starts work by
  itself and asks you when a change needs a decision.

The [hub](GLOSSARY.md#hub) runs Jig's own development and has no public
release. The [version you can install](CHANGELOG.md) runs Jig in your session.
Where a hub runs, and how it hears of a change, are
[settings of the hub](FACTORY.md#with-a-hub).

## Jig as a software factory

A [software factory](GLOSSARY.md) takes work in a standard form, passes it
through the same stations and checks every time, and measures what comes
out. Jig's factory is one line, and agents run most of its stations. An
agent takes a work item from the issue tracker, builds it and opens a pull
request. The review rounds then run with nobody watching, and a bounded
repair round settles a red build or a conflict with the base. A person
merges by default. A follow-up then settles what the merge leaves open.

The line stands on agent [scaffolding](GLOSSARY.md), and building it is most
of what Jig provides:

- **Context**: what an agent knows when a session starts: instruction files
  in layers, rules that load only where they apply, a glossary, and what each
  kind of change implies.
- **Verification**: guides that steer an agent before it acts, and checks
  that stop what slips through, with CI as the authority. Each rule names how
  hard it is to skip.
- **Knowledge**: decisions, facts and lessons kept in the repository, so the
  next session starts where the last one ended. A significant miss becomes a
  tested check.

[FACTORY.md](FACTORY.md) maps every station and who runs it, what stays with
a person, and what your own platform supplies.

Every term of art in this repository has a plain definition in
**[GLOSSARY.md](GLOSSARY.md)**. Start there when a word like "SSoT" or
"enforcement ladder" is new to you.

## Ways to use this repo

1. **Start a new project.** Follow
   [adoption/greenfield.md](adoption/greenfield.md), which combines a structured
   kickoff methodology ([seeds/project-kickoff/](seeds/project-kickoff/)) with
   day-one module adoption.
2. **Improve an existing repository.** Start with an
   **audit** ([`/jig:audit`](plugin/skills/audit/README.md)) that scores the repository against the module
   map and produces a prioritized, actionable report, then adopt modules one
   maturity level at a time ([adoption/brownfield.md](adoption/brownfield.md)).
3. **Use a single pattern.** Copy one, such as the check that generated files
   are up to date, from its module.
4. **Use the skills.** They work in any repository without being copied into
   it. Install the `jig` plugin once per machine user for Claude
   Code or Codex and commit only your repository's values. See
   [plugin/README.md](plugin/README.md).

## Structure

| Path | What it holds |
|------|---------------|
| [GLOSSARY.md](GLOSSARY.md) | Plain-language definitions of every term of art |
| [FEATURES.md](FEATURES.md) | What a team gets from Jig today: each feature with the skills that run it, the practice it carries out and what is on the roadmap for it |
| [FACTORY.md](FACTORY.md) | Jig as a software factory: the scaffolding it runs on, and its stations at the design-and-planning and execution levels |
| [ROADMAP.md](ROADMAP.md) | Open work, in priority order |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How a change to Jig is made, checked and merged |
| [GOVERNANCE.md](GOVERNANCE.md), [SECURITY.md](SECURITY.md), [TRADEMARK.md](TRADEMARK.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Who decides, how to report a vulnerability, what you may do with the name, how we treat each other |
| [docs/](docs/README.md) | Jig's own documents: kinds, decision records, defaults |
| [design/](design/README.md) | Designs of roadmap items, until they are built |
| [principles/](principles/) | The design principles behind everything here |
| [modules/](modules/) | The practice modules, each independently adoptable |
| [profiles/](profiles/) | Module compositions: Solo/Lite, Team/Standard, Regulated/Strict |
| [adoption/](adoption/) | Greenfield and brownfield adoption paths |
| [seeds/](seeds/) | Imported source material, kept as-imported for provenance |
| [plugin/](plugin/README.md) | The `jig` plugin bundles skills and the `review-arbiter` agent. Install it in Claude Code or Codex; [Antigravity CLI supports its converted skills in interactive sessions](plugin/README.md#antigravity-cli), while contested findings use the installed arbiter rubric. Skills include the pull-request drive loop, issue pickup, review and conflict resolution, and the [repository audit](plugin/skills/audit/README.md). See the [recommended third-party skills](plugin/RECOMMENDED-SKILLS.md). |
| [tools/](tools/README.md) | Runnable development tools |
| [website/](website/) | The jig-harness.dev site, rendered from this repository's documents at build time |

## Status

Every module carries the full module contract, and the auditor scores
the complete map. The plugin's version and what each release changed are in
[CHANGELOG.md](CHANGELOG.md); what comes next is in [ROADMAP.md](ROADMAP.md).

Jig is distilled from a production codebase built with AI agents, and
the repositories that use it keep feeding lessons back
(see [principles/05-learning-loop.md](principles/05-learning-loop.md)).

Jig is before 1.0: a minor version may change what a skill does or a
configuration field means, and the [change note](changes/README.md) of
each release says so. Pin the plugin to a release tag if you want to choose
when that reaches you ([plugin/README.md](plugin/README.md#update-pin-or-remove)).
One maintainer decides what goes in, and agents write most of the changes
([GOVERNANCE.md](GOVERNANCE.md)).

## Licence

Jig is licensed under the [Apache License 2.0](LICENSE). The template files
under `modules/*/templates/` and `plugin/skills/*/templates/`, which other repositories copy into their own,
are under [MIT No Attribution](LICENSE-MIT-0), so a copy needs no notice.
[NOTICE](NOTICE) lists those templates and the third-party code the plugin
vendors, each with its licence. Contributions from outside the maintainers
sign off each commit under the
[Developer Certificate of Origin](GLOSSARY.md)
([CONTRIBUTING.md](CONTRIBUTING.md#outside-contributions)); no contributor
licence agreement is asked for, and the licence will not change
([GOVERNANCE.md](GOVERNANCE.md#licence-copyright-and-name)). The name Jig
and the logo are trademarks held apart from the code
([TRADEMARK.md](TRADEMARK.md)). Report a vulnerability privately
([SECURITY.md](SECURITY.md)).

## Thanks

Jig is open source, and its own repository relies on services that other
people built and run. Thanks to the teams behind them:

- [CodeRabbit](https://www.coderabbit.ai/) reviews Jig's pull requests.
- [GitHub](https://github.com/) hosts the repository, runs its checks, and
  scans it with CodeQL and Dependabot.
- [Renovate](https://www.mend.io/renovate/) proposes the dependency updates.
- [Cloudflare](https://www.cloudflare.com/) serves jig-harness.dev.

## Working on Jig

Install [mise](https://mise.jdx.dev/) and run:

```sh
mise install
mise exec -- bun install --frozen-lockfile
mise exec -- bun install --frozen-lockfile --cwd website
mise exec -- bun run gates
```

The second install is the website's own dependencies (`website/` has its own
lockfile): the gates run its tests too.

The gate command checks formatting, lint, types, all gate self-tests, the build,
Markdown links/tables/glossary coverage, origin-reference exclusions, and the
change notes ([changes/](changes/README.md)) the release step writes into the
changelog after a merge.
GitHub Actions runs the same command on Linux for every pull request and
every push to `main` and to `hub-1.0` (the hosted-Hub program's integration
branch); there the long drive-pr suite runs in its own job, split into parallel
[test shards](GLOSSARY.md). The exception is a pull request carrying the
`ci:hold` label the drive sets between review rounds: its heavy jobs skip, and
the `gates` check fails naming the label. A pull request runs the drive-pr
suite when its changes need it, as Jig's
[change-area catalog](.config/change-areas.yaml) resolves them. The suite
runs when the drive-pr skill or something it depends on changed. A pull
request also runs the whole suite when its change selects the deepest
[validation profile](GLOSSARY.md). A push to `main` or `hub-1.0` runs
everything; only `main` releases or deploys the site. macOS and Windows run
once a day, against `main`, in the nightly
workflow: the gate set, the drive-pr suite and the website's tests on both
(Windows leaves out only the POSIX-only suites, which [scripts/gates.ts](scripts/gates.ts)
lists with the reason).
The tests use Bun's built-in runner; `bun run test` runs them alone, one test
file per processor core at a time, with the per-test timeout the slower suites
need. `bun run format` formats TypeScript and configuration; `bun run build`
bundles the command entry points into the ignored `dist/` directory.

The runnable-tool layout and non-JavaScript consumer runtime choice are in
[tools/README.md](tools/README.md). The source checkout includes module-local
and shared imports; operate it as a complete pinned checkout.
