# Glossary

Plain-language definitions of every term of art used in jig. Terms are
capitalized as commonly written; cross-references are *italicized*.

Where several words compete for one idea, the entry's term is the one to use
and its *Avoid* line names the rivals. When you meet a rival in a change you
make, use the entry's term instead.

## Core ideas

<a id="fresh-reader"></a>

- **Fresh reader** — a person or model that evaluates an artifact without the
  author's narrative or earlier review conclusions, used to test whether the
  artifact itself explains ownership, state transitions and failure recovery.

<a id="model-proxy"></a>

- **Model proxy** — a model used as a low-cost stand-in while evaluating an
  artifact's readability. Its result is kept separate from measured human
  comprehension and cannot establish a human-maintainability claim.

<a id="simplification-challenge"></a>

- **Simplification challenge** — an advisory review prompt that asks whether a
  concrete mechanism can be made smaller while preserving its behavior,
  recovery, observability and performance guarantees.

<a id="study-control"></a>

- **Study control** — a deliberately selected example that calibrates an
  evaluation: a positive control should be detected, while a negative control
  should not produce a simplification recommendation.

<a id="watermark"></a>

- **Watermark** — a deterministic digest of the exact scope and state a
  decision examined. A reader compares it with freshly derived inputs to tell
  whether a later change makes that decision stale.

<a id="occurrence-identity"></a>

- **Occurrence identity** — the stable identifier for one specific need for
  attention or action. It lets a later report settle that need without also
  settling a newer need that has the same display key.

<a id="coverage-revision"></a>

- **Coverage revision** — the version of a source's declared authority scope
  that covered an observation. It is checked with the observation and the
  hub's acceptance fence so an earlier owner cannot relabel a later report as
  historical evidence.

<a id="authority-epoch"></a>

- **Authority epoch** — one uninterrupted interval in which a source is
  authorized to report for a repository. A handoff starts a new epoch; evidence
  from an earlier epoch remains usable only when its observation and recorded
  acceptance both fall within that epoch.

<a id="grant-revision"></a>

- **Grant revision** — the increasing version of one access grant.
  A viewer and a host each have their own sequence. A protected response
  names the revision and expiry that authorized it so the browser can
  reject a late response from an older or broader grant. The hub checks
  the host's revision when [granting work](design/hub-interfaces.md#changing-access-across-partitions).
  The policy authority assigns revisions in policy-update order and
  preserves that sequence across restarts. A changed authority instance
  requires a fresh authorization handshake.

<a id="authorization-ledger"></a>

- **Authorization ledger** — the append-only record of revocations, narrower
  grants, and verified identity changes in a *hub*'s directory partition,
  advanced with a monotonic generation and mirrored outside the point-in-time
  SQLite backup set. After a restore, the hub replays entries newer than the
  restored generation before serving an authorization decision, so a backup
  taken before a revocation cannot reinstate access.

<a id="host-signing-key"></a>

- **Host signing key** — a persistent Ed25519 key pair a host generates for
  itself at enrollment, separate from the ephemeral X25519 key that decrypts
  hub-sealed credentials. The host keeps the private key locally and the
  *hub* records the public key on the enrollment and its revocation
  tombstone, so the host can sign `POST /v1/leave` and the hub can verify
  it after revocation. [Managed mode](design/hub-interfaces.md#registering-a-dispatcher)
  also requires the host to prove possession on each enrolled request.

<a id="scope-invalidation"></a>

- **Scope invalidation** — a feed event that tells a consumer to remove a row
  because its current access no longer permits it. It is not settlement
  evidence, so the consumer keeps the underlying occurrence unresolved.

- **Preflight** — a small check that runs before a stage starts, to prove a
  condition the stage needs. For example, the dispatcher checks whether an
  account can reach a tracker before launching work that must use it.

- **AI-native delivery** — building and maintaining software with AI coding
  agents as first-class participants: the repo is organized so agents can find
  the rules, run the checks, and improve the process — not just emit code.
- **Scaffolding** — everything in a repo that exists to guide agents (and
  humans): instruction files, *skills*, *rules*, glossaries, checkers. Not the
  product code itself.
- <a id="software-factory"></a>**Software factory** — a way of producing software in which work enters in a
  standard form, passes through the same stations and checks every time, and
  comes out measured, so output stays predictable as volume grows. When AI
  agents run the stations, the factory depends on the repository's
  *scaffolding* for context, verification and kept knowledge; Jig provides the
  practices to build that scaffolding and skills that run the stations. See
  [FACTORY.md](FACTORY.md).
- **Station** — one fixed step of a *software factory*, with its input, its
  output and who runs it: a skill, an agent, a tool or a person. Deciding what
  to build runs a feature through a pipeline of stations (research,
  requirements, architecture, …); the *line* runs one work item through a row
  of them, from pick-up to a merged pull request and its follow-ups. The
  *dispatcher* is no station: it starts stations of the line when nobody is at
  the keyboard. See [FACTORY.md](FACTORY.md).
- <a id="line"></a>**Line** (execution line) — the row of *stations* one work item passes
  through once a team has decided to build it: pick-up, build, open, drive,
  repair, merge and follow-up. Follow-up items enter it again at pick-up,
  so the line is a loop. The *dispatcher* starts its stations when nobody is
  at the keyboard, and the *dispatch dashboard* shows it moving. The two names are one thing: *line* in prose a
  team reads, *execution line* where *line* alone could be read as a line of
  text. See [FACTORY.md](FACTORY.md#the-line). *Avoid*: pipeline (the
  stations that decide what to build), workflow, assembly line.
- **Lifecycle map** (stage map) — the one table that publishes a repository's
  delivery loop, from steering to a closed epic and back: a row per named
  stage, the skill, command or document that owns it, and the artifact it
  hands on. It answers "what comes next?" from one page that the
  instruction file links, and a check keeps every owner it names resolvable.
  Stages are named, never numbered. See
  [M6](modules/M6-feature-delivery-pipeline/README.md#the-lifecycle-map).
  *Avoid*: a skills list grouped by category as the answer to "what comes
  next".
- **SSoT (single source of truth)** — the one authoritative place a fact or
  rule is defined. Everything else *points* to it or is *generated* from it,
  so copies can't quietly disagree.
- **Drift** — the gap that grows when two copies of the same fact evolve
  independently (a doc says one thing, the code does another). Jig's
  recurring answer: make one copy the *SSoT* and gate or generate the rest.
- **Projection** — a consumer-specific view *generated* from an *SSoT* (a CI
  path-filter, a review-gate table, a tracker-label set derived from a
  change-area catalog). Because it is generated and *freshness-gated*, it
  cannot silently disagree with its source.
- **Module** — Jig's unit of adoption: one practice area (e.g.,
  "generated-artifact freshness") packaged with its invariant, maturity
  levels, templates, and reference code. Modules adopt independently.
- **Inode** — a filesystem record that identifies a file or directory and
  holds its metadata. A filesystem has a finite number of inodes, so it can
  run out of them even when disk space remains.
- **Maturity level** — how deeply a module is adopted: **Lite** (minimum
  useful), **Standard** (production teams), **Strict** (regulated/compliance
  posture). Brownfield projects climb one level at a time. *Avoid*: tier
  (*tiered review* and deploy tiers use it), rung (a step of the
  *enforcement ladder*).
- **Profile** — a recommended composition of modules and maturity levels for a
  project shape: Solo/Lite, Team/Standard, Regulated/Strict.
- **Consumer repository** — a repository that uses Jig in any of its ways:
  through the *plugin*'s skills, by adopting modules, or by taking one
  reference pattern. Where it configures Jig, it gives its own values (its
  *consumer overlay*). Jig states the general pattern; a consumer repository
  holds one concrete, tested implementation of it, and what it learns comes
  back as *backflow*. Short form: consumer. *Avoid*: instance, downstream
  repository, target repository, adopting repository.
- **Tracker claim token** — the marker comment a claim posts on a tracker
  item (`do_item.claim_marker`) before it writes the item, so two hosts
  picking the same item can tell their claims apart: of the markers posted
  within ten minutes of a claim's own, the earliest wins and a later claim
  stands down. A marker older than that lapses. Each attempt also records
  how it ended (claimed, released or unresolved), so a claim that meets an
  earlier marker only after it wrote the item can tell whether that attempt
  holds the item, keep it when it released, and leave it to a person when
  nothing says. The tracker offers no
  conditional create for a comment, so the token narrows a race between
  hosts and does not exclude it
  ([plugin/RECORDS.md](plugin/RECORDS.md)).
- **Blocker override** — a person's recorded decision to start a tracker
  item before the items it is blocked by are finished. A claim refuses an
  item with an open blocker; in an interactive session the person may claim
  it anyway with a reason (`do-item tracker claim --override-blockers`), which
  clears refusals for open blockers. The claim states what starting early
  risks. The tracker record names the identity used to claim the item,
  the person's reason and the open blocker keys. The pull request gives
  the reason and any blocker keys as merge advice. The decision belongs
  to the person
  ([do-item](plugin/skills/do-item/README.md#starting-ahead-of-open-blockers)).
- **Tracker namespace** — the stable name of the tracker collection whose
  served assignments a repository reads: `linear:<team>` for Linear, or
  `jira:<site>:<project>` for Jira, where the site is its `https://` address. The adapter and, for Jira, its site keep
  same-named teams or projects separate. A host's `serve_defaults` maps each
  tracker namespace to the one checkout that starts unlabelled served work.
- **Consumer action** — what a Jig change asks a *consumer repository* to do,
  declared in the change note's entry after `**Consumer action:**`: whether
  it is `required` or `advised`, the levels it is taken at (`machine`,
  `configuration` or `instructions`), an instruction, and optional hints
  after `**Detect:**` that show whether a repository is affected
  ([changes/README.md](changes/README.md#consumer-actions)). Each has an id,
  the release's version and a short hash of its text. The check that will
  read them is `jig reconcile`, planned: see
  [the design](design/consumer-actions.md).
- **Consumer-actions record** — the file the release step derives from the
  changelog's released sections, listing every *consumer action* with its
  id, so a check reads them without the changelog; Jig's is
  `plugin/consumer-actions.json`, shipped in the plugin.
- **Reconciled version** — the Jig version a *consumer repository* last took
  every consumer action up to, recorded in its configuration as
  `jig.reconciled`; for repository-level actions the check reads only the
  changes after it
  ([ADR-0017](docs/adr/ADR-0017-a-repository-records-the-jig-version-it-reconciled.md)).
  Planned, not built yet: see [the design](design/consumer-actions.md).
- **Invariant** — the tool-independent statement of a practice ("every
  committed generated file has a drift check"), as opposed to any particular
  tool that implements it.
<a id="disposition"></a>

- **Disposition** — a written behavioral default ("systematic over
  improvised", "no backward compatibility yet") paired with the explicit
  condition under which it flips (its *flip condition*). A disposition
  without a flip condition becomes dogma. In the Procedures pilot's records it
  means something else: a person's decision about one [*finding*](#finding).
- **Tool delta** — a runtime-specific instruction file (`CLAUDE.md`,
  `.cursorrules`, …) carrying only what is specific to that runtime, with the
  universal instruction file brought in by the runtime's import or native
  read — never a hand-maintained second copy of it, and never only a pointer
  to it. Where a runtime has neither, a delta generated from the universal
  file and checked for freshness is a projection of it, not a copy.
- **Always-loaded context** — everything an agent runtime puts in context
  before the agent acts, in every session: the chained instruction files,
  rules with no path scope, the *discovery metadata* of every skill and
  agent, and the instructions *MCP* servers send. Each runtime and reviewer
  that reads it has a *context budget*.
- **Context budget** — how much of the *always-loaded context* one consumer
  takes in (Codex: the first 32,768 bytes of the instruction chain by
  default). Text past a consumer's budget does not reach it, usually without
  a warning, so it counts as not delivered.
- **Discovery metadata** — the name and description of a *skill* or agent
  that a runtime lists in every session so the model can choose it, paid
  for whether or not it is ever used.
- **Context window** — the amount of text a language model can take in at
  once, counted in *tokens*: the instructions, the conversation and every
  file it has read share it.
- **Compaction** — what an agent runtime does when a session's *context
  window* fills: it replaces the earlier conversation with a shorter summary
  so the session can go on. Details the summary leaves out, such as a
  decision or an owed act, are lost to that session.
- **Token** — the unit a language model reads and is billed in, a word or
  part of one; English prose runs at about 4 characters a token.
- **Load path** — the way a file reaches a runtime's context: read natively,
  or brought in by an import. A text pointer ("see `AGENTS.md`") is not a
  load path; the model may or may not follow it.
- **Portable fallback** — what an instruction says to do in a runtime that
  lacks the capability it relies on: read the skill's `SKILL.md` where there
  is no slash command, ask in plain text where there is no question tool.
  See [M0](modules/M0-instruction-architecture/README.md#invariant).
- **Control plane** — a service that tracks an agent's job and can reach a
  person on its behalf: a job runner or orchestrator that can park a job and
  raise a question there. A run that has one parks the job for an answer;
  a run with neither a control plane nor a person to answer stops and states
  the question. The *dispatcher* is Jig's first, one on each host; a
  *shared control plane* would be one for many hosts.
  See [M0](modules/M0-instruction-architecture/README.md#invariant).
- **Host-injected tool** — a tool a launcher or workspace app adds to an
  agent session without any file in the repository registering it (often an
  *MCP* server). Searching the repository does not find it and its
  configuration cannot gate it, so it is a convenience, never a dependency.
- **Artifact class** — the kind of file a standard governs, decided by what
  the file does rather than where it lives: runtime code (services, workers,
  route handlers), one-shot command-line tools that exit after their work,
  tests, and prose instruction files.
- **Vendoring** — copying external material into a repo so it remains
  available and stable regardless of the original's location or lifetime.
- <a id="mcp-model-context-protocol"></a>**MCP (Model Context Protocol)** — an open standard for connecting AI
  agents to external tools and data sources; an MCP server exposes a set of
  callable tools to any compatible agent runtime.

## Enforcement

- <a id="quality-gate"></a>**Quality gate** — a check that must pass before work proceeds (formatting,
  linting, type checks, tests, build).
- **Enforcement ladder** — the ordered places a rule can live: written
  convention → editor/local script → *agent-runtime hook* → *git hook* →
  *CI* → mandatory review step. Each rung is harder to bypass. Jig treats "which rung is this
  rule on, and what promotes it?" as a first-class question — and the rung is
  what the *auditor* scores. *Avoid*: level for a rung (a module's
  *maturity level* uses it).
- **Convention-only** — a rule that exists only as prose or habit, with no
  mechanical check. A tracked state, not a resting place.
- **Git hook** — a script that runs automatically at a git event
  (pre-commit, pre-push, commit-msg). Managed by tools like lefthook, husky,
  or pre-commit.
- **Agent-runtime hook** — a command an agent runtime (Claude Code, Codex)
  runs at its own events: before or after a tool call, when a prompt is
  submitted, when a session starts, resumes or compacts. It sees what no
  *git hook* can (the command about to run, the prompt, the session's
  transcript) and is the softer rung: it runs only where it is registered
  and trusted, so *CI* re-checks whatever it enforces. The *turn budget*
  guard in Jig's *plugin* is an example.
- **CI (continuous integration)** — the service that runs checks on every
  push/PR (GitHub Actions, GitLab CI, …). In Jig's model, CI is the
  *authority*: local hooks are conveniences that can be bypassed; CI closes
  the hole.
- **Grep gate** — a deliberately simple check that searches the codebase for a
  forbidden or required pattern. Cheap, fast, and good enough for many rules;
  each ships with a self-test so the gate itself can't silently break.
- **Fail closed** — what a gate does when it cannot do its job: its input is
  missing or unreadable, empty where its format requires content, or a
  command it runs failed. It stops with an error instead of reporting that
  nothing was found. The opposite, failing open, turns a broken check into a
  green one. An input whose format allows zero entries (a log with no events)
  may be empty; the gate then says it examined zero.
- **Could not check** — the third outcome of a gate, beside passed and found
  violations (exit status 2 by convention): the gate could not decide, so the
  fix belongs to its input or environment, not to the code under check. Never
  evidence that a change passed.
- **Release cooldown** — a minimum age a dependency release must reach
  before the dependency updater proposes it or a package manager resolves it
  (a few days), so a release that is yanked or found compromised is usually
  gone before anyone sees it. Held in the updater and in every installer,
  with exemptions as exact package names, and kept in step by one policy
  ([M1](modules/M1-gates-enforcement-ladder/README.md)).
- **Install-script allowlist** — the list of packages allowed to run
  lifecycle scripts (preinstall, install, postinstall, prepare) when
  dependencies are installed; the installer blocks every other package's
  scripts. A listed package is never auto-merged by the updater, since its
  new release runs code on every machine that installs it
  ([M1](modules/M1-gates-enforcement-ladder/README.md)).
- **Policy lockstep** — one policy file states the release cooldown, its
  exemptions and the install-script allowlist; every installer and the
  dependency updater repeat those values in their own configuration and
  units, and a gate checks they still agree, running before any install
  that could run a script ([M1](modules/M1-gates-enforcement-ladder/README.md)).
- **Push protection** — the forge's own secret scan on a push, which rejects
  a push carrying a credential before it lands. The outermost layer of a
  secret scan, behind the pre-commit hook and the blocking *CI* scan over a change's
  commits ([M1](modules/M1-gates-enforcement-ladder/README.md)).
- **Quiet mode** — the form of a *quality gate* command written for an agent
  to read: on success it prints a summary (a *verdict line* and the last few
  lines), on failure the full output, and it keeps the gate's own exit
  status, which a filter in a pipe would replace with its own
  ([M12](modules/M12-parallel-agent-ergonomics/README.md#core-pieces)).
  *Avoid*: silent mode (a flag that hides warnings or diagnostics, which
  quiet mode keeps).
- **Verdict line** — the one line per part that a gate run ends with, naming
  the part and its outcome (passed, failed with its exit status, could not
  run), so the reader of a run with several parts counts one per part; a
  part without one did not run, and never counts as passed.
- **Error classifier** — the check a retrying step applies to a failed
  command's output before retrying: only an error it classifies as
  transient is retried, anything else aborts with the original message; it
  is tested against messages recorded from the real tool
  ([M1](modules/M1-gates-enforcement-ladder/README.md#core-pieces)).
- **Pipeline index** — a page that lists a repository's pipelines and what
  each is for. A derived fact, so it is dropped, checked or generated by
  M2's ladder, never kept by hand
  ([M10](modules/M10-environments-deploy/README.md)).
- **Mutation testing** — checking a test by breaking the code it guards on
  purpose (deleting a condition, flipping a comparison) and confirming that
  the test then fails. A test that stays green against the broken code was
  not testing that code.
- **Shadow job** — a non-blocking CI job that runs a candidate tool beside
  the one in charge, on the same changes, and publishes how their results
  differ, so the candidate can be judged before it replaces anything.
- **Generated artifact** — a committed file produced by a script from some
  source of truth (an API spec from route definitions, an index from a docs
  tree). Must never be edited by hand.
- **Freshness gate (drift check)** — the check that fails when a *generated
  artifact* no longer matches what its generator would produce — proof the
  committed copy is stale.
- **Freshness triad** — the three mechanisms every committed *generated
  artifact* ships with: a regenerate script, a CI drift check, and a
  pre-commit auto-regenerate-and-stage hook.
- **Generated-file inventory** — the one declaration of every committed
  *generated artifact*: its outputs, its source, its regenerate command and
  its check. One generic runner runs every declared check in CI, so a
  generator cannot ship without its check and none needs a CI step of its
  own. It is a standalone file or the `generated:` entries of a
  *change-area catalog*.
- **Regeneration after merge** — regenerating a *generated artifact* on the
  push to the *integration branch* instead of demanding it fresh on every
  pull request: for a derivation the merge need not wait for, and as the
  backstop for two pull requests each fresh on its own and stale once both
  merged. The regenerated commit reaches the protected branch through a
  pull request on a fixed branch per generator that a person merges, and no
  commit carries a CI-skip marker.
- **Generator coverage check** — a check that the set of inputs a generator
  reads equals the set that exists, for a generator that selects its inputs
  by a list it maintains. A *freshness gate* proves the artifact equals the
  generator's output and cannot see an input the generator never reads.
- **One-way derivation** — the rule that an artifact which disagrees with
  its source is regenerated, never edited to match: the source layer emits
  every constraint the artifact carries, each link of a chain of derived
  files has its own check, a structured artifact is compared as parsed data
  with both sides normalized identically, and no derived schema is authored
  twice.
- **Commit-nothing check** — a CI check that recomputes a derivable fact
  (a count, a roster) and compares it to what the prose claims, committing
  no generated file — freshness without the merge-conflict liability of a
  committed cache.
- **Pin site** — a place that repeats a toolchain version declared
  elsewhere: a CI setup step, a container build argument, a package-manager
  field, a type package that tracks the runtime. Every pin site is gated to
  equal the one source, and a pin that differs on purpose is a registered
  exception with a reason
  ([M2](modules/M2-generated-artifact-freshness/README.md)).
- **Tally (versus constraint)** — the test for a number in prose. A
  *constraint* (a limit, a budget, `3 retries`) is part of what the text
  means and stays; a *tally* describes an adjacent list (`the 6 passes`,
  `120 skills`) and is a hand-written cache of it, which drifts when the
  list changes: it is dropped, or registered in a *facts registry* and
  checked by a *commit-nothing check*.
- **Facts registry** — the one declaration of each derivable fact prose
  states: its source (globs over the repository's files, or a command) and
  the phrasings a stated copy may take. A *commit-nothing check* re-derives
  each fact on every run and fails when a stated copy disagrees; a fact
  nobody states has nothing to check.
- **Measured marker** — the inline comment `<!-- measured -->` that exempts
  a line from the advisory lint over unchecked *tallies*: the number is a
  constraint or a measurement that stays on purpose. A note after the word
  may say how it was measured.
- **Ephemeral replay** — the strongest drift check for schema-like
  artifacts: rebuild from absolute scratch in a throwaway environment
  (e.g. replay all migrations into a disposable container), normalize, and
  diff against the committed copy — testing the whole derivation chain,
  not file timestamps.
- **Suppression token** — a documented inline marker that legitimately
  silences a specific gate at a specific spot, with a justification. A
  registry of them prevents ad-hoc, invisible exceptions.
- **Escape hatch** — a documented, legitimate way to bypass a gate (e.g.
  `git commit --no-verify` in an emergency), always paired with a higher
  rung — usually *CI* — that re-checks, so the bypass changes nothing about
  what merges.
- **Advisory gate** — a gate that reports failures without blocking, run
  that way while its precision is being proven. Every advisory gate carries
  a promotion condition (when it becomes blocking); advisory-forever is a
  tracked smell.
- **Ratchet** — a gate that tolerates the findings a codebase already has
  but fails any change that adds to them, so the count can only go down. A
  rule held at a ratchet is promoted to a hard error once its count reaches
  zero.
- <a id="gritql"></a>**GritQL** — a query language for matching patterns in source code by its
  structure rather than its text, used to write custom lint rules. Biome runs
  GritQL rules as plugins.
- **Failure channel** — one of the three ways a failure travels, decided by
  the situation rather than the author's taste: an expected outcome the
  caller branches on is returned as the *result type*, a failure that crosses
  a module boundary is thrown as a *domain error*, and a bug is raised as a
  *defect*. See [M15](modules/M15-contracts-errors/README.md).
- **Result type** — the one tagged union a function returns when an expected
  outcome can go either way: a success arm holding the value, or an error arm
  whose error carries a tag the caller branches on. One type per repository;
  a second shape for the same idea is a second channel.
- <a id="effect"></a>**Effect** — a description of work that declares the
  value it can produce, the failures a caller can handle and the services it
  needs. The TypeScript library of the same name is a candidate for running
  such work in the [hosted hub](design/hub-reliability.md).
- <a id="circuit-breaker"></a>**Circuit breaker** — a rule that temporarily
  refuses calls to a dependency after repeated failures, then admits a
  bounded probe before resuming traffic.
- **Domain error** — a typed error carrying a registered code and the
  metadata the code declares (severity, message key, recovery hint). It is
  what crosses a module boundary, and the only error the *error boundary*
  maps by its code.
- **Defect** — a bug or a broken invariant, raised through one primitive
  (`invariant(condition, message)` or a defect error type) so that "defect"
  is a mechanical property of how it was raised, not an author's judgment. It
  maps to a generic server-side failure and is never caught to drive control
  flow.
- **Defect boundary** — the one place a *defect* is caught, around the work
  it stops: one stage of a dispatcher tick, one repository's turn, the tick
  itself; on the *hub*, one unit of work (a request, a webhook delivery, a
  scheduled job's run), which also carries the unit's deadline and the one
  cancellation signal every *port* call it makes receives. It records the defect where a person reads it, with its stack on
  the error output only, and lets the work beside it go on. In Jig's plugin
  an expected failure travels as an `Outcome`, the plugin's *result type*,
  so a throw that reaches a defect boundary is a bug
  ([ADR-0012](docs/adr/ADR-0012-failures-as-values.md)).
- **Error boundary** — the one place errors reach a caller: the handler that
  maps each error to a fixed response shape (code, message key, severity,
  recovery hint, *correlation id*: the complete public field set), turns an
  error it does not know into an opaque generic code, and sends no internal
  detail on a server-side failure. A command-line tool's boundary writes an
  exit status per outcome and one line on standard error instead.
- **Correlation id** — an identifier given to one request and carried
  through its logs, spans and error response, so support can find the
  server-side detail the response does not carry.
- **Detached work** — work started and not awaited (fire-and-forget: a cache
  warmed in the background, a notification sent after the response). Nothing
  is waiting on it, so a failure in it is reported by one helper, with its
  cause, and never surfaces as a rejection.
- **Error-code registry** — the one place every error code a system can emit
  is declared, with its metadata and in one format. Every other copy of the
  codes (a client's code union, a locale's message catalog, the public
  reference) is a *generated artifact* of it, and no code is constructed
  anywhere else. See [M15](modules/M15-contracts-errors/README.md).
- <a id="orphan-code"></a>**Orphan code** — a registered error code that nothing outside the
  *error-code registry* references: dead weight in every generated copy, and
  a code a client handles that can never arrive. Its mirror, a **reverse
  orphan**, is a code-shaped literal in a hand-written document that no
  registry entry declares. An audit reports both.
- **Migration ledger** — the record of the migrations that exist to apply,
  in order: a journal file, a changelog, a revision chain, or the files'
  own sequence. Distinct from the table the runner writes to say what it
  applied. The ledger and the files match one to one, in strictly
  increasing order, so no migration can be skipped silently. See
  [M15](modules/M15-contracts-errors/README.md).
- **Fix forward** — correcting a migration that has merged, or any applied
  artifact that must not change, by adding a new one that makes the
  change, never by editing the one that ran.
- **Structure-only migration** — a migration that changes the schema
  (tables, columns, indexes, constraints, functions, policies) and no
  data. A data change is a backfill with a runtime, a lock and a rollback
  story of its own, and lives in a seed, a job or a reviewed one-off.
- **Published interface** — the part of the interface a system serves that
  external consumers build against, as its contract document declares it
  (an OpenAPI document, a protobuf package, a GraphQL schema). An operation
  is internal unless a named external consumer justifies publishing it,
  because a published operation is a commitment to its shape for as long as
  anyone integrates against it; each operation is marked once at its
  source, and the published and the internal documents are generated from
  that one source. See [M15](modules/M15-contracts-errors/README.md).
- **Bounded input** — a request input field whose contract declares what it
  accepts: a maximum length, pattern or format on a string, a maximum on a
  number, a maximum item count on an array, a closed shape on an object, a
  type on everything. The count of unbounded fields in a contract is held
  under a *ratchet*.
- **Dead code** — code nothing uses: files no entry point reaches, exports no
  module imports, dependencies no file loads.
- **Cyclomatic and cognitive complexity** — two counts of how hard a function
  is to follow: cyclomatic counts the independent paths through it, cognitive
  weighs nesting and breaks in the flow. CRAP (change risk anti-patterns)
  combines complexity with test coverage.
- **Process marker** — a literal tag in a commit-message body (e.g.
  `[reviewed: db-migration]`) recording that a mandatory process step
  happened, required by a commit-msg hook and re-verified by a gate the
  committer can't skip.
- <a id="change-area-catalog"></a>**Change-area catalog** — one machine-readable file mapping path patterns to
  named *change-areas* and their implications (which CI jobs run, which reviews
  are mandatory, which deploy tier applies). It is the *SSoT* every consumer
  reads via generated *projections*, instead of each re-hardcoding its own
  path-lists that then disagree.
- <a id="seed-area"></a>**Seed area** — a *change-area catalog* area that a changed file matches
  directly, through its `paths` or a generator's `source`: what the change
  touched. The seeds together with every area their `impliedBy` relation
  reaches, the closure, are the change's consequences; each projection reads
  one of the two.
- **Validation profile** — a named gate depth for a coding agent's own
  pre-commit/push checks, declared in the *change-area catalog* under
  `profiles:` from shallowest to deepest (for example `shallow`, which skips
  the code gates of an area with no code to gate or with code that never
  ships, and `deep`, which runs them all). An area may name its profile; one
  that names none gets the deepest — the same fail-closed default as a file
  matching no area at all.
- **Own tests** — the test directories a *change-area catalog* area declares
  as its own (`validation.ownTests`): what a change to that area runs at the
  least. Each directory must hold a test file, so a mistyped one cannot drop
  an area's tests unnoticed.
- **Separate suite** — an area's *own tests* that CI runs in a job of their
  own, because they are long or need their own dependencies
  (`validation.separateSuite`). The gate set leaves them out, and the job runs
  when the area is affected, when a *dependent test* lies in it and whenever
  the whole suite runs.
- **Dependent test** — a test file a change can affect wherever it lives,
  found by walking back from the changed files through what imports them and
  through test code that names them (a script, or a YAML, JSON or TOML file).
  CI runs these beside the *own tests* of the areas the change touches. What
  the walk cannot see, such as a Markdown file a test reads or a path built at
  run time, is left to the full runs on the main branch.
- **Self-check paradox** — the situation where a *check* validates the same
  data its own trigger condition is computed from (e.g. a catalog's structural
  check, triggered by resolving changed paths *through* that catalog). The
  fix is to run the self-check independently of the thing it's checking —
  unconditionally, or on a hand-written, literal path match — never on a
  selection computed from it; otherwise a change that breaks the check's own
  trigger skips the check along with it.
- **Code-bearing** — a *change-area catalog* area classification: changing
  it means a heavy build/test job must run. Modeled as a checker-side
  deny-list of explicitly non-code-bearing area ids (docs, spike, and
  similar) — never `category` values, since `category` is grouping metadata
  and must never select a build lane; any area not on the deny-list is
  code-bearing by default, so a newly added area fails toward the heavy gate
  instead of silently skipping it the way an allow-list would. This
  deny-list is deliberately generous and must not double as the reachability
  target of *area-class-resolved* — see **Code-bearing anchor**, below. Of a
  commit or a range: one that changes a path verification builds or tests;
  the *verified pointer* watchdog's lag counts only these
  ([M10](modules/M10-environments-deploy/README.md#the-watchdog-decides-by-cause)).
- **Code-bearing anchor** — a *change-area catalog* area explicitly
  designated as one that directly ships — a deployed service *or* a
  published package, not deployment-only (a library-shaped area can anchor
  via a release/publish reference) — *or*, for a non-shipping code-bearing
  area such as a repo-owned test harness, linter, or build tool, one backed
  by an enabled heavy-gate/build CI job running on its own paths — used only
  as the target of *area-class-resolved*'s `impliedBy`-closure check.
  Modeled the opposite way from the *code-bearing* deny-list on purpose: a
  small, hand-maintained allow-list, default-*exclusive*, so it stays a
  genuinely narrower target — reachability against the default-inclusive
  deny-list would be tautological, since closure is reflexive and every
  non-denied area trivially reaches itself. Each anchor carries a
  source-controlled *reference* external to the catalog — a deployment
  manifest or package-publish step for an anchor that ships, or the CI job
  reference for a non-shipping one — proving the reference exists and was
  reviewed — not that the area is currently live.
- **Regex-mirror guard** — the pattern that keeps a hand-written, fast CI
  regex ("did any code change?") honest against the *change-area catalog* it
  duplicates. Two directional checks compare path prefixes — every regex
  alternative's prefix belongs to some catalog area, and every
  *code-bearing* catalog area is matched by the regex — and a third checks
  that every tracked file the regex calls code-bearing matches an area. That
  is prefix synchronization over tracked files, not proof that every path
  the regex could match is in the catalog: a not-yet-tracked file under a
  broad prefix can still match no area.
- **Area-class-resolved** — the *change-area catalog* strict-maturity
  criterion proving a *regex-mirror guard*'s bidirectional sync is
  insufficient on its own: a file can match a real, schema-valid area whose
  `impliedBy` closure never reaches a **code-bearing anchor**, and still
  pass a sync check that only asks "does this file match some area?" The
  criterion requires every file the regex classifies as code to resolve,
  through the closure, to the anchor set — checking against the broader
  *code-bearing* deny-list instead would make the criterion tautological.
- **Fix-and-stage** — the pre-commit hook pattern where an auto-fixer
  (formatter, regenerator) runs and its output is re-staged automatically,
  so the commit lands already clean instead of failing.
- **Area class** — a repo-chosen boolean partition of *change-areas* used to
  scope a check to "the areas that matter for this question" (e.g. which
  areas require the heavy build, which gate a deploy). Not a schema field
  itself — each class is defined by a rule over existing schema fields — but
  a check that consumes a class must cite its rule, so two implementations
  can't silently disagree about membership. *Code area* and *deploy-critical
  area* are the two instances used by the *change-area catalog*'s
  regex-mirror guard.
- **Code area** — the *area class* answering "must the heavy build run for a
  change here?", defined by explicit non-code-bearing area ids
  on a deny-list, never by `category` (which is grouping metadata). Used by
  `checkFilterCoverage` to decide which areas a fast
  CI shortcut regex must never miss. Not identical to *deploy-critical
  area* — a CI-infra area can be code-bearing without ever being deployed.
- **Deploy-critical area** — the *area class* of every area whose
  `deployTier` is not `none`, read directly off the schema field (unlike
  *code area*, which is repo-chosen). Used by `checkFilterCodeAreaCoverage`
  to decide whether a file's resolved areas actually gate a deploy.
- **Pipeline economy** — spending *CI* only where its answer changes a merge
  decision, without letting a saving turn a failure into a pass (module M13).
  It decides how cheaply and how fast checks run, never which checks exist.
- **Aggregator job** — the one CI job a repository requires before merging,
  which waits for every other job and turns their results into one verdict.
  It exists because a job skipped by its condition counts as passing: the
  aggregator tells a job the change did not need from a job that never ran.
- **Concurrency group** — a key under which a CI provider lets only one run
  proceed at a time; a newer run with the same key cancels or displaces the
  older one. Safe only when the surviving run checks everything the displaced
  run would have.
- **Queue stall** — a CI job waiting for a machine to run on, for longer than
  any job should. Job timeouts do not count that wait, so only a separate
  watchdog notices it; when the job belongs to serialized post-merge
  verification, the watchdog also cancels the run, since it holds the slot
  every newer run waits behind.
- <a id="enterprise-managed-user"></a>**Enterprise Managed User** — a GitHub account that an enterprise
  manages through its identity provider: GitHub creates it when the
  identity provider provisions the user, from an identifier the identity
  provider supplies. On GitHub.com, its visible login joins a handle and the
  enterprise's short code with an underscore (`mona_acme`), at most 39
  characters in all; other GitHub Enterprise Cloud deployments can present
  a different visible form. Jig enforces the 39-character GitHub.com grammar
  where it reads an account's login on its
  own (a served person, the signed-in login, a reviewer, a parked
  question's person, the owners a dashboard token answers for). A managed
  user can own repositories in their own namespace (`mona_acme/tools`), so
  where Jig reads a repository's owner out of a repository's name (an
  address, the GitHub tracker and reflection settings, an issue key, a
  remote or web address, an `owner/repo` slug) it takes the short code too,
  and a user's board address (`users/mona_acme`); an organization's name
  holds no underscore, so an organization's board address takes none.
- **Expression injection** — a value an outsider can set (a branch name, a
  pull-request title, a commit message, a dispatch input) that a CI
  provider's expression syntax substitutes into a script's text before the
  shell reads it, so the value runs as code. Prevented by passing the value
  through an environment variable, which the shell treats as data.
- **Cache key** — the set of inputs a build cache hashes to decide whether a
  stored result answers a task: the sources, the lockfile, the toolchain,
  and the values of the environment variables the task reads. Complete when
  it covers every input that changes the output; a stale result is fixed by
  completing the key, never by switching the cache off (module M13).
- **Cache namespace** — the set of cache entries one key scheme and one
  key-affecting environment can reach. Two pipelines that differ in one such
  variable, or in a credential whose value selects the store (an absent
  secret reads as an empty string), write and read namespaces of their own,
  and the only symptom is one pipeline's *hit rate* at zero.
- **Cache mount** — a directory a container build keeps across builds for
  one build step alone (BuildKit's `RUN --mount=type=cache`). Nothing of it
  is committed to the image, so every step that reads it declares it; M13's
  cache-mount check fails a step that does not.
- **Hit rate** — hits over hits plus misses among one run's cacheable tasks,
  reported in the run's summary. The number that shows a declared cache
  storing nothing, or a split *cache namespace*, which nothing else reports.
- **Runner class** — the size of machine a CI job runs on (its cores and
  memory), bought by the minute at a rate per class and named by a provider
  or vendor label. Chosen per job from its measured work; the jobs that only
  decide or report run on the smallest (module M13).
- **Runner-minutes** — the minutes CI jobs held a runner, summed per job,
  per pipeline or per change; the unit pipeline cost is measured and
  compared in. The class's rate turns it into money.
- **Cost per change** — the runner-minutes spent on CI per merged change,
  counting every run on the change's heads and its post-merge run; the
  number that makes a per-push leg comparable with CI.
- <a id="formal-verification"></a>**Formal verification** — checking a
  precise rule against a mathematical model or proving it under stated
  assumptions. To test whether the running system follows the model,
  [replay the same steps](design/hub-verification.md#how-to-replay-a-failure)
  against the implementation and compare outcomes.
- <a id="quint"></a>**Quint** — a language for modeling how a system
  changes in steps. A model checker such as Apalache searches for steps
  that break a rule within chosen bounds.
- <a id="apalache"></a>**Apalache** — the model checker Quint calls. It
  examines every sequence of steps up to a stated length and returns a
  counterexample trace when a rule can break.
- <a id="lean"></a>**Lean** — a proof assistant. Lean 4 checks that the
  argument for a statement follows from its definitions and assumptions.
- <a id="turborepo"></a>**Turborepo** (Turbo) — a tool that orders
  build and test tasks by their dependencies and reuses matching
  results. The [hub proposal](design/hub-verification.md#how-to-build-and-release)
  uses it across packages managed together by Bun.
- <a id="proof-obligation"></a>**Proof obligation** — a requirement that
  something keeps a proof. It takes two forms. A handler's obligation is an
  entry in the *boundary map* naming the handler's path, the package that
  owns it and the task whose evidence proves it; moving or deleting the
  handler fails the package check unless the entry follows it, names a
  replacement that takes it over, or is retired with a reason
  ([packages](packages/README.md#the-boundary-map)). A theorem's obligation
  is an entry in the *obligation register* naming the theorem, its expected
  statement, the axioms and constants it may use, and the *retirement
  records* of the tests it replaces; the compiled check fails when the
  theorem is missing or differs
  ([replacing a test with a proof](formal/README.md#replacing-a-test-with-a-proof)).
- <a id="obligation-register"></a>**Obligation register** — the Lean file
  `formal/JigFormal/Obligations.lean` that lists every theorem obligation.
  The compiled check builds it and fails when the register is empty, a
  listed theorem is missing or states something else, the project constants
  its statement and proof use directly differ from the entry's list, or
  anything it depends on rests on an axiom the entry does not allow
  ([replacing a test with a proof](formal/README.md#replacing-a-test-with-a-proof)).
- <a id="retirement-record"></a>**Retirement record** — the entry under a
  theorem that identifies one retired test assertion, its production replay,
  and the evidence that a deliberate defect caused a check to fail both
  before and after replacement. See [replacing a test with a proof](formal/README.md#replacing-a-test-with-a-proof).
- <a id="boundary-map"></a>**Boundary map** — the one checked data file
  (`packages/boundaries.json`) that records which *release line* each
  workspace package belongs to and which handlers owe a *proof obligation*.
- <a id="joined-gate"></a>**Joined gate** (joined replay) — the check
  `bun tools/formal/check-hub-replay.ts`, which replays the hosted Hub's
  recorded Lean and Quint cases through the *contract subject* and the real
  SQLite storage. At each step a layer replays, it compares the decision,
  the state the Hub serves, the records that survive a crash and the step's
  effects with the model, leaving out only the facets and fields that layer
  declares it cannot observe. It fails on an undeclared difference, on stale
  recorded evidence or on a seeded fault it does not detect. A case stops
  early at a *declared boundary*; one that reaches an operation a layer does
  not have yet stops there and is reported as partial, with the issue that
  owes it. See
  [replaying the same cases through every layer](formal/README.md#replaying-the-same-cases-through-every-layer).
- <a id="contract-subject"></a>**Contract subject** — the test-only stand-in,
  built on the test-only route skeleton, that the *joined gate* replays the
  recorded cases through without calling the Hub's request handlers. A pass
  through it shows the tests are ready, never that a real handler is correct. It is
  not an *independent contract case*, which is a hand-written expectation for
  one operation. See
  [replaying the same cases through every layer](formal/README.md#replaying-the-same-cases-through-every-layer).
- <a id="declared-boundary"></a>**Declared boundary** — a step of a
  *joined gate* case where storage must refuse what the model accepts:
  storage withholds a receipt the model issues once the grant revision of its
  reservation is no longer the host's enabled one (revoked or superseded) or
  the reservation's lease is no longer the current lease, and after a
  revocation it refuses to settle or escalate an admitted effect
  the model still settles or escalates. At that step the gate requires
  storage's exact refusal, no effect and unchanged records, then stops the
  case. It is not the *boundary map*, which records the release lines of
  packages. See
  [replaying the same cases through every layer](formal/README.md#replaying-the-same-cases-through-every-layer).
- <a id="verification-obligation"></a>**Verification obligation** — a
  specific, falsifiable claim about a change and the evidence required
  to establish it. See [assessing verification](design/hub-verification-assessment.md).
- **Verification leg** — one of the places a check runs for one change: the
  editor, a pre-commit or pre-push hook, a remote sandbox, CI. CI is the
  *authoritative leg*, the only one a merge waits for; the others give
  earlier feedback and select no more work than CI does for the same
  change (module M13).
- **Reopen condition** — the checkable statement, written with a decision,
  of what would make the team revisit it: a registered metric, a comparator,
  a threshold and a window. Without one a decision is re-argued instead of
  re-checked.
- **Cost ledger** — the record of every decision that changed what a
  pipeline spends, each with its measurement before and after and its
  *reopen condition*. M13's cost-ledger check fails an entry that lacks
  them or whose after-measurement is past its due date.
- <a id="release-copy"></a>**Release copy** — a stored, self-contained JSON
  snapshot of the hosted hub's machine-facing wire contract captured from a
  released git commit (under `packages/protocol/compatibility/releases/`).
  The hub compatibility gate compares the current contract against every
  release copy inside the 8-week compatibility window (or the initial baseline
  copy until the first release replaces it). See
  [ADR-0040](docs/adr/ADR-0040-a-hub-works-with-older-machines.md).
- <a id="gated-addition"></a>**Gated addition** — a new field, enum value, or
  union variant in a hub-to-machine message that the hub sends only to callers
  that opted in through a sign-in capability, a new message version, or an
  opt-in request header unknown to older releases in the 8-week window.
- <a id="declared-addition"></a>**Declared addition** — an entry in
  `packages/protocol/compatibility/declared-additions.json` recording a
  *gated addition* so the hub compatibility gate verifies its gate exists in
  the current contract, is absent from active older *release copies*, and
  still matches a real wire difference. See
  [hub protocol compatibility](design/hub-protocol/README.md#compatibility-across-releases).

## Process

- **Topic coordination** — the stage before pickup where a person brings
  several linked ideas without a single work item, and `/jig:orchestrate`
  turns them into recorded decisions, a reviewed plan and started issues.
  Its coordinating session stays with the person and delegates investigation,
  plan maintenance and filing. It does no implementation. It shapes work
  before the line; unlike a *steward*, it does not inspect the dispatcher's stopped work or propose recoveries.
- **Topic (Hub)** — a line of work or thought that outlives one session, with
  an owner, an audience, a brief, decisions, tasks and a timeline. Proposed as
  the Hub's form of an *orchestration notebook*; private until its owner
  shares it.
- **Shelf** — the proposed place in Jig for pages, pictures and reports made
  for people to look at. Each version of an item is fixed, so a decision can
  name exactly what it rested on.
- **Passkey** — a sign-in key that a person's device keeps and uses only after it
  has checked the person, by fingerprint, face or the device's own unlock. Its
  answer can be bound to one exact text, so it can show what the person confirmed.
- **Leading session** — the one agent session that asks and writes for a *topic
  (Hub)*. Proposed. Its lead is a **term**: a number that goes up with each change
  of hands, with a key that every write needs, so an earlier session cannot write.
- **Ordinary and protected questions** — the two sorts of question in a *topic
  (Hub)*, told apart by the Hub and never by the agent. An ordinary one is a
  choice that can be undone, and its answer authorizes nothing. A protected one
  would authorize something, cannot be undone, or is of a kind that the Hub does
  not list as ordinary. Proposed.
- **Reported answer** — an answer that a person typed in an agent's chat and that
  the *leading session* passes on, marked as reported. Only an ordinary question
  can have one. Proposed.
- **Sealed frame** — the proposed way to show a page that an agent made: its
  scripts run, but it cannot reach Jig, the person's session or other pages.
- **Pause** — the time in which work waits for a person, from the moment an
  agent needs an answer until the work goes on. It describes the wait, never
  the person.
- **Track** — one related strand of a loosely bounded topic, investigated
  separately during *topic coordination* before the person decides how the
  strands fit together.
- **Survey** — a read-only investigation of one *track* in a fresh session,
  with a bounded return, opened-file evidence, existing positions quoted,
  evidence against the idea and uncertainty made explicit.
- **Plan keeper** — the separate session maintaining the reviewed plan
  during *topic coordination*. It receives answers, issue numbers and
  demotions from the coordinating session, keeping plan-tool mechanics out
  of the person's discussion.
- **Orchestration notebook** — the host-local record of one *topic
  coordination*: a folder outside every repository, never committed, holding
  the topic's current state, rewritten whole at every change, and a dated
  journal that is only ever added to. A fresh session given only the topic
  resumes from the state, so a handover needs no agent's private memory.
- **Standing grant** — a person's leave, given once in a *topic
  coordination*, for its coordinating session to make *mechanical
  recoveries* without asking each time. It is
  recorded in the *orchestration notebook*, covers only the recoveries it
  names, and never covers a decision the person keeps.
- **Mechanical recovery** — a recovery that puts stopped work back where it
  already stood, decides nothing about what the work contains, and whose
  safety the line checks itself: re-arming a drive stopped for a transient
  cause, releasing a stale claim, running again a follow-up that failed
  without asking a person anything.

- **Cause fingerprint** — a stable identity for one cause of a scheduled
  failure, built from the check or prerequisite, its scope and a normalized
  failure signature. It excludes changing details such as run IDs and times,
  so repeated failures find one issue. See
  [M11](modules/M11-process-observability/README.md#scheduled-failures-one-issue-per-cause).
- <a id="fencing"></a>**Fencing** — protection against a worker that still believes it holds an
  expired lock. Each lock acquisition gets a number larger than every earlier
  one, and every write carries it; the store refuses a write whose number is
  older than the newest it has seen, so the replaced worker cannot overwrite
  its successor's work. See the
  [scheduled-failure reconciliation design](design/scheduled-failure-reconciliation.md#tracker-interface-and-retry-safety).
- **Flood breaker** — a per-cause limit on repeated failure notifications.
  After a declared number of consecutive failures it announces suppression,
  keeps the cause open and continues collecting evidence. Confirmed recovery
  closes the issue and re-arms reporting; silence does not. See
  [M11](modules/M11-process-observability/README.md#scheduled-failures-one-issue-per-cause).
- <a id="watched-workflow"></a>**Watched workflow** — a workflow a repository
  will name in `ci.watch_workflows` on its default branch. The hub will cache
  its run references, and reconciliation and remediation will act on its
  failures. Planned, not built yet: see the
  [reactive remediation design](design/reactive-remediation.md#trusted-ref-watch-policy).
- <a id="recovery-closure"></a>**Recovery closure** — closing the canonical
  tracker issue on a later complete passing run of the
  [watched workflow](#watched-workflow) that covers the same branch and scope
  and executed the job, step or check whose failure opened the issue. A passing
  run observed as older than the latest failure never closes it. Planned, not
  built yet: see the
  [reactive remediation design](design/reactive-remediation.md#owner-leased-m11-canonical-issue-reconciler).
  *Avoid*: confirmed recovery, mechanical recovery (both name other ideas).
- <a id="host-health"></a>**Host health** — the operational health of an
  enrolled dispatch host, observed as a host silent past three of its tick
  intervals, reporting repeated preflight or credential health failures, or a
  hub partition reporting red apply lag or persistent webhook drift. The
  design frames a silent or unhealthy host as a read-only operations card for
  a person. Planned, not built yet: see the
  [reactive remediation design](design/reactive-remediation.md#host-health-extension-silent-or-unhealthy-dispatch-hosts).

- **ADR (architecture decision record)** — a short numbered document capturing
  one significant decision, its context, and its consequences. Append-only
  history: superseded ADRs are marked, not rewritten.
- **Skeleton file / tissue** — a *skeleton file* holds an architectural contract
  (layer rules, a published interface, the schema of record), is owned by
  people and is read-only for agents; everything else is *tissue*, the
  implementation agents may change freely. Skeleton files are listed in an
  inventory, and a change to one needs recorded authority: an edit to the
  inventory, or a commit trailer naming an approved *ADR*
  ([skeleton-file gate](modules/M5-adr-practice/reference/skeleton-gate/README.md)).
  Unrelated to the "skeleton" templates, which are starting points to copy.
- **Frontmatter** — the machine-readable metadata block at the top of a
  document (a YAML header: type, status, lifecycle, owner, freshness date).
  Validated against a schema so a docs tree stays queryable and its lifecycle
  is mechanically checkable rather than guessed.
- **Authority hierarchy** — a written, single-valued precedence order for
  resolving contradictions between documents (e.g. generated ground truth >
  decision records > feature docs). Turns "which doc wins?" from a judgment
  call into a lookup.
- **Path-scoped rule** — a *frontmatter* rule that applies only to the
  documents under a path prefix, for a subtree whose vocabulary differs from
  the rest (a runbook directory that must name its service, an archive that
  may hold only archived documents). It can narrow the tree's vocabulary,
  never widen it ([frontmatter check](packages/harness/src/skills/docs/frontmatter-check/README.md#path-scoped-rules)).
- **Orphan document** — a document no other document lists under `related:`
  in its frontmatter. Ordinary Markdown links are not counted, so an orphan
  may still be linked from a page body; it is a candidate for a declared
  relation or for retiring, not proof that nothing leads to it. An *orphan
  report* lists them as a warning, never a failure
  ([index generator](packages/harness/src/skills/docs/index/README.md#orphan-report)).
- <a id="sticky-stamping"></a>**Sticky stamping** — how a generator dates the documents it writes: the
  `last_updated` date advances, in UTC, only when the output changed, and
  otherwise keeps the date the file already carries. It keeps generated
  documents honest without rewriting files whose only change is the date
  ([stamp](packages/harness/src/skills/docs/stamp/README.md)).
- **Codemod** — a one-shot script that rewrites many files mechanically, such
  as bringing every document's frontmatter into line before a validator is
  tightened. Run as survey, plan, then apply, one commit per kind of change
  ([M4 adoption](modules/M4-docs-governance/README.md#adoption-steps)).
- **Deferral** — a sentence in a document that hands work to the tracker:
  "tracked to closure", "a follow-up will be filed". It is a promise that
  an item exists, so it must name one, and the item must stay open. A
  **deferral marker** is a configured phrase that makes a block of prose a
  deferral. The static gate checks that a deferral names an item; a scheduled
  check asks the tracker whether the item has closed since
  ([M4's deferral check](packages/harness/src/skills/docs/deferral-references/README.md)).
- **PRD (product requirements document)** — the document defining *what* a
  feature does for users and why — deliberately separate from *how* (the
  architecture doc).
- **Spec resolver and spec adapter** — the read-only step that turns what a
  work item says must be built (requirements, acceptance criteria and tasks,
  written in its body or kept in a file it links) into one list with stable
  ids, each qualified by where it came from; and one implementation of that
  reading for one layout of such documents. The `body` adapter reads the
  item's own `## Spec`, `## Requirements` and `## Acceptance criteria`
  sections; an adapter per repository layout is planned. The resolver reads
  only inside the repository, never a file Git ignores, and fetches no web
  link ([design](design/spec-link.md)).
- **PR (pull request)** — a proposed change to a repository, opened so it can
  be reviewed and checked before it is merged into the *integration branch*.
  Most of Jig's execution process runs around one.
- **Draft PR** — a pull request opened in "not ready for review" state so CI
  and the reviewers that read drafts can run before it is marked Ready, which
  summons the reviewers that wait for Ready. A human marks it Ready, or a
  *PR drive loop* does at the point the *pull-request policy* names.
- **Integration branch** — the branch pull requests land on (often `main`),
  where everyone's changes meet. Jig's tools read it from the
  repository's default branch unless configuration names another.
- **Developer Certificate of Origin (DCO)** — a short statement a
  contributor agrees to by adding a `Signed-off-by:` line to each commit,
  certifying that they wrote the change or otherwise have the right to submit
  it under the project's licence.
- **NOTICE file** — the file beside a project's `LICENSE` that names its
  copyright holder and lists the parts under other licences: here the
  templates under MIT No Attribution and the vendored third-party code. The
  Apache License requires anyone who redistributes the project to keep it.
- **Forge** — the service that hosts a repository and its pull requests,
  reviews and checks (GitHub, GitLab, …).
- **Stacked pull request** — a pull request based on another open pull
  request's branch instead of the *integration branch*, so dependent work can
  be reviewed before what it builds on merges. A *native* stack records the
  final target in the *forge*'s own stack metadata; a plain *branch chain*
  records it nowhere, and tools have to walk the chain of bases to find it.
- **Release line** — a long-lived branch that keeps an earlier version of a
  product maintained (`release/2.4`) beside the *integration branch*. A fix
  for that version lands there first, and is carried forward to the newer
  branches afterwards, often by automation. In the *boundary map* the term
  means something else: a group of workspace packages that release together
  under one tag prefix (`hub-v`).
- <a id="program-branch"></a>**Program branch** — a long-lived branch that one program of work lands on
  instead of the *integration branch*, so the program's changes reach
  installations only when the branch is merged back. A program may also
  freeze the integration branch meanwhile, as Jig's hosted hub program does
  by choice
  ([ADR-0033](docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
- <a id="replace-in-place"></a>**Replace in place** — building a replacement by moving or rewriting the
  old code directly and deleting what it supersedes in the same change,
  instead of building the new code beside the old and deleting the old in
  one change at the end. Code with no place in the target architecture is
  deleted even sooner, once kept code no longer imports it. Behaviour is compared with a captured *release
  baseline*, not with old code kept in the tree.
- **Pull-request policy** — a repository's declared rules for how pull
  requests are shaped: whether they may stack, which base an item's pull
  request targets (the *integration branch*, or a *release line* its labels
  choose), how branches are named, how titles and commit messages carry the
  issue key, whether they open as drafts and when they are marked Ready, how
  a pull request links its issue, and how large it may be.
- **Merge class** — in release v0.442.6, a repository rule that selects pull
  requests whose exact reviewed head the dispatcher may merge; nothing on the
  hosted Hub reads one. The default branch defines
  the class, its checks and its exclusions. See [delegated merge](plugin/CONFIGURATION.md#delegated-merge).

<a id="merge-wish"></a>

- **Merge wish** — a person's recorded instruction to the hosted Hub to merge
  one pull request, now or once it is ready. It names the commit the person
  saw, can be withdrawn until the merge is sent, and is not itself a
  permission: the merge still passes every condition. See
  [merging from the dashboard](design/merge-from-dashboard.md).

<a id="merge-check"></a>

- **Merge check** — an agent's read-only look at one exact commit and base just
  before a merge, which answers pass, block or unsure with its findings. It
  adds to the required checks and never merges.
- **Shadow mode** — running a repository's delegated merge policy (its
  *merge classes*) against live pull requests while recording what it would
  merge, or why it would refuse, without merging anything. A person compares
  it with what people merged before switching the policy to merge, as a
  *shadow job* is judged before it replaces anything. See
  [shadow mode](plugin/CONFIGURATION.md#shadow-mode).
- **Merge base** — the most recent commit two branches share. A merge
  compares each branch with it to see what each side changed; a pull
  request's own changes are its diff against the merge base with its base
  branch.
- **Conflict marker** — the `<<<<<<<`, `=======` and `>>>>>>>` lines git
  writes into a file where it could not combine two sides' changes. A file
  that still holds one is not resolved.
- **Integration side** — in a merge, rebase or cherry-pick that stopped on
  conflicts, the side that carries the *integration branch*'s changes, as
  opposed to the side carrying the work being brought in. Git's own names,
  "ours" and "theirs", swap meaning between a merge and a rebase, so
  Jig's conflict tooling names each side by this role instead.
- **Conflict hotspot** — a file that conflicts again and again as parallel
  pull requests merge, usually because it keeps in one place something every
  change adds to (a count, a list, a version). Measuring the conflicts
  finds it; moving that fact out of the shared place removes it.
- <a id="recurring-rework"></a>**Recurring rework** — the same work redone
  across many runs while each run stays inside its own limits: the same
  changes conflict again, one change undoes another, or a person steps in
  more often. Only a comparison of windows of evidence shows it
  ([M11](modules/M11-process-observability/README.md#rework-across-runs-a-worked-example)).
- <a id="opposing-edits"></a>**Opposing edits** — a later change that undoes
  an earlier one at the same path: it removes the lines the earlier change
  added and puts back the lines it removed, each by at least a declared share
  (where the earlier change only added, or only removed, that one side
  decides). Replacing the lines with other lines is no undo, and two changes
  touching the same file is only overlap. A revert someone states, and a person
  correcting their own change, are kept apart from an undo between different
  owners.
- <a id="post-merge-repair"></a>**Post-merge repair** — a later merged change
  that reverts or repairs an earlier merged change within a declared follow-up
  window, reported as a stated revert, a stated repair or a candidate repair.
  A planned follow-up and a mechanical change are never repairs. A candidate
  is a lead to check, not a verdict
  ([M11](modules/M11-process-observability/README.md#what-happens-after-the-merge)).
- <a id="stated-revert"></a>**Stated revert** — a later change whose message
  says it reverts an earlier change. It is kept apart from a candidate repair
  and from a stated repair.
- <a id="stated-repair"></a>**Stated repair** — a later change that names an
  earlier change as the origin of the defect it repairs. It is kept apart
  from a candidate repair.
- <a id="candidate-repair"></a>**Candidate repair** — a later change of a
  declared repair type that modifies or deletes an earlier change's lines
  above declared thresholds for how many lines, what share of the later
  change and how soon. It is a lead, not a verdict, and its rate is reported
  unadjudicated; a seeded audit sheet hides each row's group so a person can
  grade a sample and the report can state precision.
- <a id="planned-follow-up"></a>**Planned follow-up** — a later change that
  settles a review finding an earlier change deferred. It is expected work
  and never counts as a repair.
- <a id="delivery-unit"></a>**Delivery Unit (DU)** — a proposed estimate of
  the engineering work represented by a delivery. Compare scores under
  the same policy revision and a comparable *workload mix*. Measure time,
  risk, quality and business value separately.
  See [Delivery Units](design/hub-delivery-units.md).
- <a id="fact-matrix"></a>**Fact matrix** — a table of every fact an
  assessment depends on, naming for each its producer, stable identity,
  correction revision, occurrence and observation times, access and
  retention rules, how a gap is shown and where it is stored or carried.
  A fact with no field or column is recorded as a deferral or an
  unsupported measure rather than assumed.
  See [the hosted hub's fact matrix](design/hub-storage/fact-matrix.md).
- <a id="period-summary"></a>**Period summary** — the totals the hosted hub
  stores for one day or month: the sum, how many facts stated a value, how
  many did not, and a histogram with fixed bounds. It outlives the facts it
  was worked out from. When one of them changes after they are gone, the
  summary is *withdrawn*, since nobody can work it out again.
  See [counting and trimming](design/hub-storage/README.md#counting-and-trimming).
- <a id="measurement-boundary"></a>**Measurement boundary** — the repositories
  that a measured fact tells something about. For a fact about work it is fixed
  when the fact is recorded. The hosted hub keeps totals apart by it, so that
  it never has to guess whether a total gives away work a reader may not see.
  See [counting and trimming](design/hub-storage/README.md#counting-and-trimming).
- <a id="trimmed-evidence"></a>**Trimmed evidence** — what the hosted hub
  keeps of a measured fact once its 28 days are over: its identity, revision,
  day and boundary, a digest of what it said, whether it was disputed, and for
  a run or a claim the run it was about and the run above it. The hub knows the
  fact by it when the source reports it again, or when a related run or claim
  arrives later, and does not count it twice.
  See [counting and trimming](design/hub-storage/README.md#counting-and-trimming).
- <a id="coverage-gap"></a>**Coverage gap** — the hosted hub's record that it
  could not read a source item, such as a pull request or an issue, with one
  reason from a closed list and, when known, the earliest time to try again.
  A gap changes no fact the hub holds, and the next confirmed read closes it.
  See [source writes](design/hub-storage/README.md#source-writes).
- <a id="inventory-scan"></a>**Inventory scan** — a complete enumeration of
  one source scope, such as a repository's pull requests, that finds items
  the hosted hub still lists and the source no longer has. A scan only names
  candidates: the hub deletes one after a direct read confirms it is gone, or
  when the source has signed a snapshot of the whole scope without it.
  See [inventory and scoped reads](design/hub-storage/README.md#inventory-and-scoped-reads).
- <a id="contract-input-set"></a>**Contract input set** — the
  list of reconciled documents, schemas, examples, storage files and
  regression cases that shared validators and clients are generated from,
  with one recorded digest per source file and a digest for the inventory
  and decisions. The decisions cover deferrals, unsupported measures,
  required workflows and settled conflicts. The gate derives a snapshot
  identifier from the recorded digests. See
  [the hosted hub's input set](design/hub-protocol/contract-inputs.json).
- <a id="contract-freeze-gate"></a>**Contract freeze gate** — the check that
  blocks generating shared contracts until the *contract input set* is
  current and every required fact reaches its reader, every stored record
  kind is registered, no conflict is open and the regression cases hold.
  See [`verify-hub-freeze.ts`](tools/design/verify-hub-freeze.ts).
- <a id="audience-binding"></a>**Audience binding** — the generated part of
  a shared contract that one kind of client builds in: only the routes its
  boundary allows (the browser's viewer routes, an enrolled host's routes,
  a local worker's channel), the validators those routes name, and a
  runtime that refuses another audience's route, an incompatible version or
  a missing capability before anything is sent. A client built from one
  binding cannot issue another's calls. See
  [the packages' audience bindings](packages/README.md#audience-bindings).
- <a id="independent-contract-case"></a>**Independent contract case** — a
  black-box expectation for one protocol operation, written by hand from the
  protocol and workflow documents rather than produced by the contract
  generator: the request and caller, the expected reply, the state change and
  the effects that must not happen. Because it shares nothing with the
  generator, it can catch a mistake the generator repeats. See
  [the hosted hub's contract cases](design/hub-contract-cases/README.md).
- <a id="workload-mix"></a>**Workload mix** — how much of each kind of work
  (features, documentation, fixes) a window holds. A window with more of a
  kind that always conflicts more shows a higher share without any change in
  how each kind fares, so a comparison reweights each kind by the baseline's
  mix before it calls anything worse.
- <a id="kept-row"></a>**Kept row** (planned) — the one record the *hub* keeps
  of a run or of a finished change after its raw records are gone: what the
  change was, what was in force, what it took and what came of it. It holds no
  text and names no person. See [the analytics design](design/analytics.md#the-kept-row).
- <a id="trial"></a>**Trial** (planned) — giving a new setting, such as another
  model, to about every second item of a kind, dealt by chance, so that a
  later difference can be put down to the setting. See
  [the analytics design](design/analytics.md#did-it-help).
- <a id="merge-replay"></a>**Merge replay** — merging the two parents of a past merge commit again,
  without a working tree (`git merge-tree`), to see what conflicted then and
  why. Jig's conflict report replays every merge in a range of time and gives
  each conflicting region a *cause*: a fact every change edits in one place
  (a count, a list, a version), or two changes to the same lines.
- **Live conflict record** — the line of JSON Jig's conflict tooling appends,
  for each conflicted file, when a merge, rebase, cherry-pick or revert
  concludes: which file, why it conflicted, what was decided, and whether a
  review-loop round started the resolution. It keeps the conflicts a merge replay cannot see, because a
  rebase leaves no merge commit to merge again.
- **Conflict rate** — for one file, the share of the merged pull requests
  that changed it in a window and met a conflict before they merged, counting
  only those whose conflicts the *merge replay* or the *live conflict record*
  observed. The dispatcher refreshes each repository's rates once a day; a
  file too few pull requests changed takes a default rate.
- **Changelog** — a file listing each release's notable changes, newest
  first, written for the people who use the *released artifact* it belongs
  to. Jig's follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):
  one heading per plugin version, and an **Unreleased** heading for changes
  that no release carries yet. Jig's is written from *change notes* by the
  release step, never by hand.
- **Change note** — a small file a pull request adds with its changelog
  entry and the release it needs, in place of an edit to the changelog and the
  version that every pull request would otherwise make. After the merge, a
  release step writes the notes into the changelog and moves the version, so
  parallel pull requests never conflict over either. Also called a changeset
  or a news fragment by the tools that use them
  ([changes/](changes/README.md), [M12](modules/M12-parallel-agent-ergonomics/README.md)).
- **Released artifact** — a thing a repository publishes at a version for
  others to install, embed or consume: a package, a command-line tool, a
  plugin, a service's client library. Each has one changelog, written for
  the people who use it, and its own version; a change that reaches none of
  them gets no entry. A repository can release several, at their own
  versions ([M16](modules/M16-releases-versions/README.md)).
- <a id="release-baseline"></a>**Release baseline** — the recorded behaviour of a released artifact,
  captured by installing the released bytes outside the checkout and
  observing each entry point: its digest, its arguments, what it prints and
  what it refuses. Presently the workflow inventory is checked against it;
  comparing a replacement with it is future work. See the
  [hosted hub's parity cases](design/hub-parity/README.md#the-release-baseline).
- **Semantic versioning (semver)** — a version scheme of three numbers,
  `major.minor.patch`, whose change says what an upgrade does to the people
  who use the software: a new major version may break something they rely
  on, a new minor version adds capabilities compatibly, a new patch version
  only fixes defects. Before 1.0.0 a minor version may break things
  ([semver.org](https://semver.org)).
- **Version source** — where a repository keeps its released version, for
  the `changelog` skill: in files (JSON, TOML, YAML or a plain `VERSION`
  file, each at a key) or only in its git tags. The release step moves it, and
  checks that every file agrees first
  ([skill](plugin/skills/changelog/README.md)).
- **Version placeholder** — text a file holds until a release knows its
  version, such as `since: next` in a field that records the version that
  added it. The release step replaces it with the version it makes, in the
  files the configuration names, since a branch cannot know that version
  before it merges.
- **HITL (human-in-the-loop)** — a decision class that must be made by a
  human, never autonomously by an agent (merges, releases, destructive
  operations, scope expansions). Kept in an explicit registry.
- **BWC (backward compatibility)** — keeping old interfaces working when
  things change. Jig treats "when do we start paying for BWC?" as an
  explicit *disposition* with a flip condition (e.g., first real customer
  data), not an unstated assumption.
- **De-scarring** — cleaning a finished document of review findings,
  corrections, and reviewer dialogue ("scars") so it reads cleanly; the
  history stays in PRs, issues, and git — not in the artifact.
- **Scar class** — one of the four kinds of scar *de-scarring* removes from a
  promoted document: review dialogue (S1), a correction-in-place ledger (S2), a
  completed-work ledger (S3), and an archaeological layer of superseded states
  (S4).
- **Keep test** — the de-scarring question for each sentence: would a reader
  who never saw the old state decide wrongly without it? If yes, the sentence
  stays, rewritten as a present-tense constraint.
- **Closure invariant** — the rule that a finished row may leave a plan,
  checklist or backlog only when its *closure anchor* is verified: the issue it
  names is closed and opening it confirms the gap is truly resolved, or the
  thing it delivered is present in the source of truth. No anchor, the row
  stays and the missing anchor is reported. Part of *de-scarring*
  ([scar classes](plugin/skills/descar/references/scar-classes.md)).
- **Completeness register** — a maintained statement of current coverage, such
  as a list of every requirement a contract must address with a `covered` mark
  on each. Its rows are live claims people rely on, not finished-task residue,
  so *de-scarring* corrects a stale row in place and never deletes it
  ([scar classes](plugin/skills/descar/references/scar-classes.md)).
- **Design brief bundle** — the numbered set of Markdown files and images
  handed to an external design session as its only input.
- **Design handback** — bringing an external design session's returned bundle
  into the repository, preserving accepted repository fixes and checking the
  result before it becomes the design to implement
  ([design-brief-builder](plugin/skills/design-brief-builder/SKILL.md)).
- **Export base** — the commit holding a design bundle's raw delivery, before
  repository fixes. The next handback compares that delivery, the repository's
  accepted version and the newly returned version in a three-way merge.
- **Claude Design** — a hosted design tool, and the one external design
  session a *design brief bundle* is prepared for so far. The design work
  happens there, not in the repository; Jig's
  `design-brief-builder` skill prepares the inputs and audits them
  ([design-brief-builder](plugin/skills/design-brief-builder/SKILL.md)).
- **Tweaks** — the list of states (at least three meaningful ones, such as
  empty, typical and error) that a design brief asks the prototype to let a
  reviewer switch between, so one prototype shows how the design behaves across
  cases ([bundle templates](plugin/skills/design-brief-builder/references/bundle-templates.md)).
- **Reality grounding** — comparing a design's assumptions with the actual
  schema and code, citing file and line, to find where they agree and where
  they differ.
- **Anti-prescription audit** — a check of a design brief before it goes out
  that removes answers decided in advance, so the designer solves the problem
  instead of drawing the author's solution.
- **Decision sheet** — a self-contained HTML page for one call a human must
  make, rendered from a typed source: the question, the options, what would
  have to be true for each, and a citation for every claim. Jig's
  decision skill writes one when it escalates instead of ruling.
- **Explainer sheet** — a cited, commit-dated page (HTML and Markdown) of how
  part of a system works today: the flow as numbered steps, claims grouped in
  sections, each with its source.
- **Sheet kit** — the shared reading system both sheets are built on: layout,
  citations in the margin, escaping, and a freshness guard that compares the
  citations against the commit the facts were checked at.
- **Archify** — an open-source tool that draws architecture diagrams from typed
  JSON sources. An *explainer sheet* embeds its static drawing as a figure, and
  the sheet's freshness guard checks the figure against its diagram source
  ([explainer sheet](plugin/skills/explain/references/explainer-sheet.md#figures)).
- **Precedent pass** — the mechanical search of a repository's ADRs, policy
  files, rules and glossary that runs before an agent rules on a dilemma, so a
  question already decided is answered from the record, not re-decided.
- **Architect mandate** — the standing brief of the agent that rules in the
  decision skill's third phase: verify every load-bearing claim against the
  code before endorsing it, stress-test the risky parts, and trust nothing
  another agent asserts without evidence
  ([decide](plugin/skills/decide/SKILL.md#the-architect-mandate)).
- **Simplified Technical English** — a controlled form of English
  (ASD-STE100), first written for aircraft maintenance manuals: one meaning per
  word, short sentences, active verbs. A prose linter can check text against
  its structural rules, for example text that asks a human to decide.
- **Flag label** — an issue-tracker label that *drives process* rather than
  just categorizing (e.g., "has-migration" → a mandatory review gate fires).
- **Label taxonomy** — the one file that lists every label an issue may
  carry, in families (types, *flag labels*, *label groups*, *label
  categories*), with the rules between them, so labels are chosen from a
  closed vocabulary and checked before an issue is written
  ([M9](modules/M9-tasks-memory/README.md);
  [file-issue](plugin/skills/file-issue/README.md#the-label-taxonomy)).
- **Work type** — the kind of work an item is (bug, feature, improvement,
  task, spike), derived from its type label, the tracker's own issue type or
  its title prefix, with one question asked only in an interactive session
  where none of those identifies it; it sets how much each delivery station
  does for the item, never which stations exist, and never lowers a depth a
  *flag label*, a catalog review or a gate raises
  ([design](design/work-types.md)).
- **Label group** — a family of a *label taxonomy* an issue carries at most
  one label of, such as a size or a repository; a required group, exactly
  one.
- **Label category** — a family of a *label taxonomy* whose labels share a
  prefix (`area:billing`, `area:search`) and of which an issue may carry
  several; a required category, at least one. An open category accepts any name matching a pattern after the
  prefix. A field-only category holds values the tracker keeps in a field
  it reads as labels but never writes (a Jira version field read as
  `fixversion:2.4`): they are set on that field after filing, never filed
  as labels.
- **Facet** — a label that refines another and means nothing without it,
  such as the stakeholder label beside a human-in-the-loop flag; the
  *label taxonomy* says which label it requires, and the label validator
  rejects it alone. Not an *issue facet*.
- **Dashboard filter facet** — one independent property of a dashboard card,
  such as its repository or act, whose selected values narrow that dashboard
  view. It is unrelated to a *facet* in a label taxonomy or to an *issue
  facet*.
- **Issue facet** (facet, where only issues' facts are meant) — one of the
  facts every work item carries beside its labels, its type, its priority
  and its size, held by the *tracker interface* as a value that means the
  same in every repository: a type from the *label taxonomy*'s type list,
  a priority from 1 (urgent) to 4 (low) or none, a size from the
  taxonomy's size group. The interface reads and writes all three on every
  issue; where the tracker keeps the value is its *facet store*. The skills
  read the value, never the label or field behind it, and every filing
  through the interface is checked for all three
  ([Tracker facets chapter](plugin/protocol/tracker-facets.md)).
- <a id="facet-store"></a>**Facet store** (store) — where a tracker keeps one *issue facet*: the
  tracker's own field for it (`native`, such as GitHub's or Jira's issue
  type), a custom field the repository names (`field`), or a label per
  value (`label`). Each facet has a default store per *tracker adapter*: on
  Jira and Linear the one it has always had; on GitHub Issues labels where
  the repository's issues carry them, else the organization's matching
  field, read by detection. A repository names its own in
  `issue_tracker.facets`, and no repository's store moves unless its
  configuration says so ([Tracker facets chapter](plugin/protocol/tracker-facets.md)).
- **Sensitivity flag** — a *flag label* marking a change that carries extra
  obligations, such as a database migration, a published contract, personal
  data or a manual operational step. `decide` reads them under fixed names:
  `has-migration`, `api-change`, `dpa-relevant` (personal data covered by a
  data-processing agreement) and `manual-ops`. A fired flag sends a call to a human instead of an agent
  ([decide](plugin/skills/decide/SKILL.md)) and widens the review a change gets.
- **Epic** — an issue whose sub-issues are each delivered as their own pull
  request, while the epic itself tracks the whole. A `do-item` session takes
  one sub-issue at a time; the dispatcher starts an epic's ready sub-issues
  in parallel, in the order and parallelism its execution plan sets, or
  without one alongside the other ready work. Jig's `do-item` skill picks up the
  next sub-issue and follows the epic's order when a machine-readable
  execution plan is present
  ([do-item](plugin/skills/do-item/SKILL.md)). An epic is defined by its role
  (an outcome too large for one pull request, and the unit progress is
  reported on), not by how many children it has, and it closes on an
  *acceptance verdict*, never on a count of open children
  ([M9](modules/M9-tasks-memory/README.md#work-item-rules)).
- **Acceptance verdict** — the recorded outcome of reviewing an *epic*
  against its designed scope: accepting (with or without follow-ups), or
  rejecting because its *main promise* does not work. An accepting verdict, or a *waiver*, is what lets an epic close
  ([M9](modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)).
- <a id="main-promise"></a>**Main promise** — the outcome an *epic*'s goal
  states, in one sentence: what someone can do, or can rely on, once the epic
  is delivered. An *acceptance verdict* rejects the epic only when this does
  not work; every other gap is tracked outside the epic
  ([M9](modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)).
- **Waiver** — a person's recorded decision, on the *epic* itself, to close it
  without an *acceptance verdict*. It stands in for a review nobody ran and
  never overrides a rejecting one.
- **Tail** — an open child of an *epic* that the epic was never scoped to
  finish, such as a legal sign-off, an operator step, review debt or a
  person-only check (plain `hitl` or `ops-pending`). At
  closure a tail is linked back and given a comment naming the epic, then
  unparented and moved to the standing destination for its kind. New review
  deferrals go straight to the backlog with related links; they never become
  children merely because their origin belongs to the epic.
- <a id="follow-up-epic"></a>**Follow-up epic** — an *epic* that holds work found while another epic
  was under way, which that epic's designed scope does not need. It is
  linked to the original epic by a `related` relation, never as its child,
  may have another type (quality work beside a feature, for example), and
  starts only when a person assigns it or opts the host in, since ranking
  grants no authority to start
  ([ADR-0031](docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
- <a id="placed-child"></a>**Placed child** — an open child of an *epic* that was added after the
  epic's *execution plan* was last rendered. `/jig:plan-epic` places it in a
  lane of its own with no edge, since plans default to parallel, and holds it
  as a *human gate* until a planning session has read it against its open
  siblings, so an open step with no blocking edge never becomes eligible
  unexamined.
- <a id="scope-candidate"></a>**Scope candidate** — a not-started child of an *epic* that carries a
  mechanical sign its designed scope may not need it: its live priority is set
  and both its live and rule-derived priorities are below the baseline the
  epic's priority rule gives its children, or it waits on an unfinished issue
  outside the epic. A sign is evidence for a person to weigh; a move to a
  *follow-up epic* is always an approval row
  ([ADR-0031](docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
- **Person-checks list** — one standing open issue that holds the checks only
  a person can perform after an epic's designed scope is delivered. At
  closure, person-only tails move there; an epic's own owed operator step is
  filed there too, so the epic can close without declaring the check done.
  The destination is named by `issue_tracker.person_checks`; its closure
  wiring is planned ([M9](modules/M9-tasks-memory/README.md)).
- **Execution plan** — the order of an *epic*'s children, kept on the epic
  as a section with a machine-readable block (`execution-plan-v1`): each
  child's precedence band (its depth in the order), its lane (a group of
  related children, which orders nothing), whether it waits on a person,
  and the edges between children with their reasons. The pickup and the
  dispatcher read it; the *epic planner* writes it
  ([design](design/epic-planner.md)).
- **Human gate** — a step of an *execution plan* that waits on a person before
  an agent may start it: a child carrying the configured human-in-the-loop
  label or one of its facets (such as `<label>:legal`), or one the plan
  marks with its reason. A plan cannot cancel such a label
  ([design](design/epic-planner.md)).
- **Epic planner** — the skill that writes and keeps an *epic*'s *execution
  plan*: it records each real dependency as a native tracker relation,
  renders the plan, applies the mechanical changes on its own and asks a
  person once for the changes that need judgment
  ([design](design/epic-planner.md)).
- <a id="critical-path"></a>**Critical path** — the longest chain of an *epic*'s open children that
  must land one after another, each child weighted by its size. Its children
  take the epic's priority in the *epic planner*'s priority rule.
- **Lane** — a group of related children of an *epic*, named for the reader,
  in the *execution plan*. Being in one lane orders nothing: only an edge
  between two children does.
- **Precedence band** — a step's depth in an *execution plan*'s order. Band 1
  waits on nothing in the plan; a step in band 2 or later waits only on its
  own predecessors and live blockers. A band is a depth, never a barrier that
  every earlier step must clear.
- **Changeset** — the list of writes an *epic*'s plan needs to match the
  tracker, in two parts: the changes that apply on their own (a blocker the
  plan records, the plan section) and the changes that need one approval (a
  closure, a priority change, a dropped blocker). The approval is a *digest*
  of the rows the person saw, so it writes nothing once the epic or the plan
  has moved ([design](design/epic-planner.md)).
- **Ops check** — the command a repository may declare
  (`plan_epic.ops_check_command`) to say whether the operator step a child is
  waiting on is complete. Only a complete answer with evidence lets the *epic
  planner* propose closing the child; without the command it never does. A
  merged issue closes on the same answer only when its own evidence shows a
  step is owed; an issue that owes none closes without asking the command
  ([CONFIGURATION.md](plugin/CONFIGURATION.md)).
- **Relation statement** — a hold or an order stated as data rather than a
  sentence: subject references, a relation word from a closed list (such as
  "waits on"), object references, a count and an optional reason. Each reference carries its
  kind (issue or pull request), state, link and counterpart, so a view can
  show it as a chip with its link ([design](design/epic-planner.md)).
- **Pickup hold** — a person's hold on one tracker item, written to the
  dispatching host's own state rather than to the tracker. It
  keeps the item out of new launches until `release` withdraws it, and leaves
  work already running alone. Unlike a tracker label hold, it is host-local;
  unlike a serialized-area hold, it names one item, not a shared area.
- **Epic census** — the read-only count of how a repository's started *epics*
  stand, kept by the fleet-health sensor: *finished-but-open* (every child is
  closed, the epic is not), *tail-blocked* (nearly all delivered, one or two
  children still open) and *orphan-risk* (no children, project, owner or
  repository). It changes nothing; it points at the epics the closure step
  should look at, and closing one still takes an *acceptance verdict* or a
  *waiver* ([M11](modules/M11-process-observability/README.md)).
- **Shipping item** — the work item whose own pull request carries a change,
  as opposed to the *epic* that contains it. A *flag label* that fires a gate
  goes on the shipping item.
- **Severity mapping** — the one table that turns a finding's severity into
  the tracker priority it is filed with, shared by every
  path that files an issue so they cannot disagree.
- **Slug** — a short form of a title that is safe to use in a name: its first
  few words in lower case, joined by hyphens. A repository can have the
  workspace launcher name an issue's branch with the issue key followed by
  the slug of its title (the launcher left with the `hub-1.0` cutover and
  lives on `main`).
- **Git reflog** — a local history of where a Git reference, such as a branch
  or `HEAD`, pointed. `git reflog` can locate commits no longer named by a
  branch. A missing linked working directory does not prove its commits
  disappeared from the clone's shared Git storage; inspect the surviving
  branch references and reflogs before reconstructing work.
- **Reftable** — Git's newer format for storing references (branches, tags and
  `HEAD`) in compact binary tables instead of one file per reference. A
  repository chooses it at creation with `--ref-format=reftable`; tools that
  rely on a reference's lock file, such as `HEAD.lock`, find none there.
- **Worktree** — a git feature giving one repository multiple working
  directories, letting several agents work different branches of the same repo
  in parallel on one machine. *Avoid*: workspace for the checkout itself; a
  workspace is what a *workspace provider* opens around a worktree.
- **Local loop** — on `main`'s release, the dispatcher's fastest refresh,
  `jig dispatch local --apply`, run by its own timer every 30 seconds unless
  the machine file says otherwise: it reads only the host it runs on (the load
  and memory,
  whether a recorded run's processes are still alive, whether a session
  ended), calls nothing outside it and so spends no *budget*. It writes what
  it read as the *local view* and wakes a repository's tick, once, when a run
  ended with no end recorded, a session ended while its launch record is
  open, or a launch held for load could now start; it never starts a stage,
  since a launch is admitted only under the tick's own lock
  ([the dispatcher's refresh cadences](design/dark-factory-dispatch.md#refresh-cadences)).
- **Local view** — the one record the *local loop* writes in the
  dispatcher's state database: each gauge's fill and the gauge that binds,
  whether each recorded run's processes are alive or gone, and each
  session's state, every value stamped with the time it was read. The
  dashboard shows it beside the last tick's record, each with its age; it is
  for showing and waking, never an input to admitting a launch
  ([the dispatcher's refresh cadences](design/dark-factory-dispatch.md#refresh-cadences)).
- **Probe share** — the part of a limit's hourly allowance (`probe_share`,
  default a tenth) that the dispatcher's change probes together may spend,
  counted from the cost ledger's `probe` rows of the current clock hour, so
  probes that run whether or not anything changed leave room for the woken
  ticks and the passes. A probe request that would pass it is refused until
  the next hour, and the probe skips that run, saying why. It puts a floor
  under each probe's interval: the cost of a run times an hour over the
  share's part of the allowance, which install and the tick's report say
  when it raises an interval, and the dashboard says as a need only where
  the machine file names that interval and the floor from the design's
  estimate, not a run's observed cost, is above it
  ([configuration reference](plugin/CONFIGURATION.md),
  [outbound calls](design/outbound-calls.md#probes-in-the-budget)).
- **Load admission** — letting one more heavy run start on a machine only
  while it has room for it: the predicted load (the recent load average plus
  the cost of runs started too recently to show in it) stays under a share
  of the cores and the available memory above a floor, and the first run is
  always admitted. M12's resource lock admits runs into its *slots* this way
  ([M12](modules/M12-parallel-agent-ergonomics/README.md)).
- **Slot** (of a resource lock) — one of the numbered locks a run may hold
  for a named resource lock; the first is the lock's own name. A run holds
  one; an *exclusive* holder holds all of them.
- **Worktree namespace** — the data namespace (a database schema, a
  database, a key prefix) a *worktree* derives from its own identity, so
  worktrees sharing one database server never share tables. Created with an
  owner and an expiry, reaped by that owner once the worktree is gone or the
  expiry has passed, and never the production namespace, which carries no
  prefix.
- **Worktree scratch** — working files the agents of one *worktree* keep in
  a gitignored directory of it (`.context/` in Jig's skills). Every agent in
  that worktree shares it, each file with one writer or as an append-only log
  under a lock; they outlive one session but only a session in that same
  worktree sees them, so nothing another worktree, or a person not working
  in it, needs belongs there
  ([memory tiers](modules/M9-tasks-memory/templates/MEMORY-TIERS.md)).
  Throwaway working files go under `.context/scratch/`, and a working
  directory that nothing needs once the work is finished carries a
  `CACHEDIR.TAG` file; `jig gc` keeps anything else under `.context/` until
  it is preserved, except a drive's handoff file (`pr-drive-<PR>.md`), which
  it sets aside whole without archiving, so keep nothing there you need.
- **Cache directory tag** — a file named `CACHEDIR.TAG`, starting with a
  fixed signature line, that a tool leaves in a directory it can rebuild or
  no longer needs, so backup tools and collectors can tell that directory
  from content that may be the only copy of something. Jig's scripts tag
  their working directories under `.context/` this way, and `jig gc` sets a
  tagged directory aside where any other ignored content keeps a worktree
  ([the collector's rule](packages/harness/src/gc/README.md#ignored-content)).
- **Collection kind** — one class of resource a machine's garbage collector
  knows how to judge and remove (worktrees, scratch directories, container
  volumes, merged branches, tool state, registered processes), shipped with
  its own *lifecycle predicate*. A repository enables a kind and supplies the
  facts it needs; it cannot register a command in its place
  ([resource GC design](design/resource-gc.md)).
- **Lifecycle predicate** — the test that proves a resource is no longer in
  use, from a fact about its life rather than its age: its pull request
  merged, its worktree is gone, its owner process exited. Age is only an
  extra guard on top of it.
- **Collection receipt** — the record every garbage-collection run leaves,
  a report-only run included: the kinds it evaluated, each resource with its
  outcome (collected with its proof and size, would be collected, refused
  with its reason, unverified) and the exit status.
- <a id="recovery-transaction"></a>**Recovery transaction** — the
  journaled way a collector would remove a *worktree* without losing bytes
  written to it after its files were checked: it records what it is about to
  do, moves the whole directory into a private place on the same filesystem,
  and only then retires the worktree's registration. A collector that stops
  part-way reads the record when it starts again and, where the paths and the
  registration allow, finishes retiring the registration or puts the tree
  back. Otherwise, as when the old path is occupied or the backend cannot be
  reached, it keeps what survives for a person to reconcile
  ([resource GC design](design/resource-gc.md#proposed-recovery-for-worktrees-with-verified-files)).
- <a id="writer-boundary"></a>**Writer boundary** — a limit the operating
  system enforces, not one tools agree to honour, that keeps a process still
  writing into a moved *worktree* from creating a second tree at the old
  path. It must outlast a collector crash and hold until no old writer can
  reach either place; where a backend cannot set one up, the worktree is
  kept ([resource GC design](design/resource-gc.md#proposed-recovery-for-worktrees-with-verified-files)).
- **Machine-local store** — a folder outside every *worktree*, one per clone
  and at a path the user can move, where tools keep what the worktrees of one
  machine share: locks, *leases*, a review loop's records, a working copy of
  a brief. Not a memory tier: it must hold no work state the tracker lacks,
  so that deleting it costs a rebuild and loses no decision
  ([memory tiers](modules/M9-tasks-memory/templates/MEMORY-TIERS.md#the-machine-local-store)).
- **Handoff** — the note one session leaves so another can carry on: what is
  done, what remains, what was decided, what is uncertain, and the command
  that resumes the work. It goes on the tracker item, never in *worktree
  scratch* ([memory tiers](modules/M9-tasks-memory/templates/MEMORY-TIERS.md#handoffs)).
- **Monorepo** — one repository holding many applications/packages, usually
  with a shared task runner and shared quality gates.
- **Verified pointer** — a branch or tag that a delivery pipeline advances only
  when post-merge verification passes, so "merged" and "verified" stay distinct
  facts. Deploys ship the verified pointer, not the latest commit; a watchdog
  decides why the pointer lags the default branch, heals a *dropped trigger*
  within a budget of attempts, and pages on the faults a person must repair
  (heals that keep ending without a verdict, a pointer that did not move after
  a passing verification, a stalled runner queue, divergence, an observation
  it cannot read); a running verification, failed gates and a
  documentation-only lag need nothing.
- **Dropped trigger** — a push the CI provider never turned into a run, or a
  run that ended without a verdict (cancelled, timed out, never started), so
  the gates never decided and nothing failed. The one cause of a lagging
  *verified pointer* a watchdog heals on its own, by dispatching verification
  at the tip once a grace window has passed, until a budget of such
  dispatches at the same tip is spent.
- **Back-merge** — the recovery for a *verified pointer* that diverged from
  its branch: a merge commit on the integration branch whose tree is the
  branch's own and whose second parent is the pointer's tip. It restores the
  ancestry a fast-forward needs without merging any of the diverged content;
  forcing the pointer back is never the recovery.
- **Cadence registry** — the one file listing every scheduled job and how
  often it must produce a result, with the grace it may be late by and the
  number of failures in a row that make it *red*. A scheduled workflow missing
  from it is a job nobody watches, so a check fails it. See
  [M11](modules/M11-process-observability/README.md#heartbeat-a-stopped-schedule-is-stale-never-green).
- **Stale (job)** — the class of a scheduled job with no result inside its
  cadence plus grace, or none at all, unless its failures in a row already
  make it *red*: it stopped running, was disabled, only
  ever got cancelled, hung, or never ran. The job's last result is old, not
  current, so a stale job is never green, and a watcher fails for it as for a
  red one. A cancelled or skipped run is not a result.
- **Dead-man's switch** — a check that alarms when an expected signal does *not*
  arrive. The heartbeat watcher reports to an external monitor on success and
  on failure; if the watcher itself stops, the report goes missing and the
  monitor raises the incident. Reporting only on failure would make a dead
  watcher look like a healthy quiet one.

<a id="digest"></a>

- **Digest (content digest)** — a hash of an artifact's exact bytes, such as
  the `sha256:…` that names a container image (`image@sha256:…`). Unlike a
  tag, which can be moved to other bytes, a digest always names the same
  content, so a deploy that names one ships exactly what was verified.
- **Build once** — the practice of building an artifact a single time and
  promoting those same bytes, by *digest*, through every environment, with
  per-environment settings supplied at deploy time rather than compiled in.
- **GitOps** — running deployments from git: a controller (such as Argo CD or
  Flux) keeps an environment matching what a git ref holds, so a deploy is a
  commit to that ref and a rollback is a revert.
- **Rendered state (release-state ref)** — the fully generated deployment
  manifests for an environment, with *digests* filled in, kept on a ref of
  their own that a *GitOps* controller reads and only one dedicated machine
  identity writes, so the source line's release pointer stays a pure
  fast-forward of verified commits.
- **Trusted ref** — the ref a promotion's own workflow definition and gate
  code are loaded from: the *verified pointer*, never whichever branch the
  person starting the promotion happened to pick, since a manually started
  workflow runs the copy of itself that lives on the chosen branch.
- **Post-deploy identity check** — the step that ends every deploy: the live
  environment must report the exact artifact identity that was promoted, its
  rollouts must be ready, and a readiness check that exercises the
  application's critical dependencies (its database, where it has one) must
  pass before the deploy counts as done.
- **Ephemeral environment** — a disposable, cheap preview environment spun up
  per pull request or branch and torn down after, so changes can be exercised in
  something realistic without a shared long-lived staging server.
- **Test-data factory** — a generator of realistic, tenant-isolated, resettable
  seed data, so tests and preview environments run against representative data
  rather than hand-made fixtures or a copy of production.
- **Reaper (symmetric teardown)** — the scheduled job that removes what the
  delivery system created once it has expired or lost its creator: a
  preview deployment, an *ephemeral environment*, a test tenant, a
  *worktree namespace*. Teardown is symmetric with creation: whatever
  creates a resource writes its owner and its expiry at creation, and the
  reaper keyed to that owner reads them back. A destructive reaper reports
  by default, acts only on an explicit opt-in, and refuses production.
- **Promotion gap** — the work items that have reached one environment but
  not the next, computed from version-control ancestry as the commits
  between the two environments' pointers (`production..verified`), never
  kept by hand in tracker fields. Its count per environment pair is a
  process metric.
- **Environment currency** — whether an environment that is deliberately
  behind runs a version a given check applies to. The floor is derived from
  history (the newest commit touching a path the check depends on), the
  deployed version is read from the environment's pin, and ancestry decides;
  a non-current environment's cell is removed from the check's matrix, not
  skipped, so it reports neither a false red nor a false green.
- **Test tier** — a class of test suite with its own trigger and time
  budget: **unit** tests (one piece of code, no real services) on every
  push, **integration** tests (code against real services such as a
  database) when their paths change, and *end-to-end tests*: the full sweep
  nightly or on demand, and the tests of journeys nothing else checks on
  every push to the default branch ([M14](modules/M14-testing-strategy/README.md)).
- **End-to-end test (E2E)** — a test that drives the whole running system
  through its real interfaces, as a user or client would. The slowest *test
  tier*, so the full sweep, whose journeys other checks already cover, runs
  on a schedule rather than per change; end-to-end tests that are the only
  check of a critical journey run on every push to the default branch,
  before the `verified` pointer moves.
- **False green** — a check that reports success while the thing it claims
  to check is broken: a suite that skipped itself, a *test double* that
  accepts anything, a test that was never seen to fail.
- **Skip tripwire** — a check at the end of a CI job that reads the test
  runner's machine-readable report and fails the job when the suites it
  exists for executed zero tests (the test cases not skipped), so a suite
  that skipped itself, or a selection that matched nothing, cannot report a
  *false green* ([M14](modules/M14-testing-strategy/README.md)).
- **Flaky test** — a test that sometimes passes and sometimes fails on the
  same code, because of timing, shared state or an unreliable dependency.
- **Known-failure baseline** — a committed list of the tests known to fail
  in one place (a platform, a suite), each with the reason and the issue
  that owns the fix. A run that fails only on listed tests passes and one
  that fails on any other test fails, so a new regression stands out from
  the old ones; a listed test that passes is reported so its entry is
  removed, and the list only shrinks. It makes a run that is red for known
  reasons a signal again while those failures are fixed.
- **Lock quarantine** — displaced lock directories or recovery marker files
  kept under a distinct name so a later lock holder cannot mistake them for
  the current lock. The drive's state reaper reports these entries and retires
  them once a day has passed with no earlier-release driver writing in the
  clone. This stores old lock artifacts;
  *flaky-test quarantine* sets aside unreliable tests.
- **Flaky-test quarantine** — setting a *flaky test* aside so its failures
  stop blocking merges while it is fixed, without hiding them: the test keeps
  running and reporting, and the quarantine list is reviewed and short
  ([M14](modules/M14-testing-strategy/README.md) lists it as future work).
- **Stale test** — a test whose failure predates the change under work and
  was not caused by it: its subject moved, its premise no longer matches the
  code, or the base it was last green on has changed since. Known only by
  reproducing the failure with a *fresh-base probe*; fixed inline when the
  fix is cheap, otherwise deleted with a tracker item recording what it
  covered ([M14](modules/M14-testing-strategy/README.md)).
- **Fresh-base probe** — running a failing check again on a freshly fetched
  base branch, in a throwaway *worktree*, before the failure is attributed to
  a change. The failing test passes on the base (the failure is the
  change's), fails there, read from that test case's own result in the
  runner's report rather than from its name in the output (a *stale test*),
  or the probe cannot decide (the fetch failed, no worktree, a different
  failure), and a failed fetch is never read as a pass
  ([M14](modules/M14-testing-strategy/README.md); `fix-ci` ships it as
  `probe-base.ts`).

<a id="repair-origin"></a>

- **Repair origin** — the change that introduced a defect a repair change
  fixes, stated in the repair's commit message as one `Repair-Origin`
  trailer: a change (`#<PR>` or a commit id, with how it was established),
  `none` when the defect is not a regression, or `unknown` when the origin
  was looked for and not established. One change carries one statement,
  read from history alone; `unknown` is always acceptable, and a guessed
  origin is worse than `unknown`. The statement lets the cost of a merged
  change be counted and traced to the check that let the defect through
  ([M8](modules/M8-learning-loop/README.md#a-cause-that-returns),
  [M11](modules/M11-process-observability/README.md#rework-across-runs-a-worked-example)).

- **Evidence record** — the kept proof that a check ran: the command, the
  working tree it ran against (every tracked file, with its staged and
  unstaged changes, and every untracked file Git does not ignore), its exit
  code, the test counts from the
  runner's own report, and the start and end of its output. An edit to the
  tree after the run makes the record stop applying, so "the tests pass"
  points at a run rather than a sentence
  ([design](design/verify-and-debug.md)).
- **Hypothesis ledger** — the written list of guesses tried while debugging
  one failure: each guess, the change made to test it, the *evidence record*
  of the result and whether it held, written before the change is made. It
  is what a bounded debugging attempt hands over when its budget runs out
  ([design](design/verify-and-debug.md)).
- **Behaviour pin** — a test that asserts the defective behaviour of a
  dependency that a workaround compensates for, run against the real
  dependency and named for the workaround. It fails on the release that
  fixes the defect, which is the signal to retire or adapt the workaround,
  never to update the assertion
  ([M14](modules/M14-testing-strategy/README.md)).
- **Runtime canary** — a scheduled job that runs the most informative test
  suites, and a compiled-binary smoke test, against the next release of the
  runtime or a driver (its canary, nightly, beta or release-candidate
  channel), blocks nothing and records the exact build it used, so an
  incompatibility is known before the upgrade and a red run can be
  attributed ([M14](modules/M14-testing-strategy/README.md)).
- **Test double** — a stand-in for a real dependency in a test (a fake,
  stub or mock). An honest one rejects what the real dependency would
  reject, so a wrong call fails the test instead of passing it.
- **Mutation check** — proving a test can fail by breaking the code it
  covers on purpose (misspelling a flag at a call site, removing a
  condition), watching the test fail, then restoring the code.
- **Injected clock** — the current time handed to code as a dependency
  (an object with a `now()` method) instead of read from the system, so a
  test can fix or advance time.
- **Isolation predicate** — the condition that hides data a caller must not
  see: another tenant's rows, soft-deleted records, what an authorization
  rule denies. Tested against the engine that evaluates it, with data that
  would leak if it were missing.
- **Test-data builder** — a function that returns one value of a declared
  contract type with fixed defaults, which a test overrides field by field;
  a change to the type fails the type check, or the completeness lint an
  ecosystem needs for that (Go's `exhaustruct`), instead of a test. Unlike a
  *test-data factory*, it makes values in the test process rather than
  seeding a database.

## Review & learning

<a id="jig-procedure"></a>

- **Jig procedure** — a proposed way to repeat a maintenance check. It
  names the evidence to examine, where a model may help and how to verify
  the result. A team could define one locally or select it by name at a
  fixed revision of a shared *procedure catalog*.
- **Procedure catalog** — a proposed collection of named procedures,
  checks and instructions that a team maintains in its own repository.
- **Sealed study (Procedures pilot)** — a comparison of a check with and
  without a model over past changes, whose cases, rules and limits were fixed
  under one digest before either ran. Any change of them is another study.
- **Grading packet (Procedures pilot)** — what an independent person grades of
  a sealed study: everything both sides observed and advised, shuffled, with
  nothing that says which side it came from.

<a id="finding"></a>

- **Procedures pilot finding** — one cause that a check reported in one
  repository. Seeing the same cause again updates it rather than adding
  another.

<a id="intervention"></a>

- **Intervention** — in the proposed Procedures pilot, a merged change meant
  to remove the cause of a [*finding*](#finding), recorded with the goal it should meet.

<a id="recheck"></a>

- **Recheck** — in the proposed Procedures pilot, a later look, after an
  *intervention*, at whether its cause is still there.

<a id="judge"></a>

- **Judge** — in the proposed Procedures pilot, a model that examines
  the same evidence as a check and can propose adding or dismissing a
  finding. An independent grader assesses the result.

<a id="jig-exchange"></a>

- **Jig Exchange** — a proposed directory for finding extensions, their
  authors, access requirements and evaluation results. A listing grants
  no permission to run an extension.

- <a id="blind-reading"></a>**Blind reading** — an independent account of
  what a pull request diff's observable behaviour does, written from only
  the relevant diff and bounded code context. It is frozen before a
  separate comparison sees the description, and excludes the title, commit
  messages, issue text, prior reviews, check results and future fixes.
  The comparison checks the description against it, grounding each
  material discrepancy — an omitted side effect, scope creep or a claim of
  unfinished behaviour — in evidence. It checks whether a description
  matches the diff, not whether the change does what the issue asked
  (*checking intent*), and adds to ordinary semantic review rather than
  replacing it
  ([M7](modules/M7-pr-lifecycle-review/README.md#checking-a-description-against-the-diff-a-study),
  [the study](design/blind-reading-study.md)).
- <a id="checking-intent"></a>**Checking intent** — asking whether a
  change does what its issue and acceptance criteria asked, which an
  intent-aware reviewer's issue context helps answer. Distinct from a
  *blind reading*, which asks whether the description matches the diff's
  observable behaviour; an accurate description can still be the wrong
  change.

- **Shadow reviewer** — an in-house automated PR reviewer that runs alongside
  commercial review bots in comment-only mode, so its quality can be measured
  against them before it's ever allowed to block anything.
- <a id="review-lens"></a>**Review lens** — one additive, numbered check taught to a reviewer (a
  prompt module or checklist bullet), typically born from a documented miss.
  A repository numbers its own (`LENS-NNN`); a *seed lens*'s `jig.` id
  (`jig.swallowed-failure`) serves as its number.
- **Seed lens** — a *review lens* Jig ships rather than one a repository grew
  from its own misses: the review form of one rule a Jig module states, for
  the part of the rule no gate can check.
- **Tiered review** — a review that runs cheap pattern checks first, contract
  checks second, and an expensive semantic review last; each tier can block
  or warn, and a change only pays for the tiers its file types need.
- <a id="reserved-change"></a>**Reserved change** — in Jig's own repository, a
  change that merges only after the maintainer's own approval: security,
  sign-in or authorization, releases, workflows, the licence, governance or
  the merge rules. A change that may be one is treated as one.
  [ADR-0003](docs/adr/ADR-0003-a-person-merges.md#decision) says when an
  agent may merge it after approval of the checked head.
- **Red-team review** (adversarial review) — a review that reads a document
  on purpose against it, looking for what is wrong, missing or unclear
  rather than confirming what is there. The reviewer starts in **fresh
  context**: a session or subagent that has not seen the document being
  written, since one that helped write it tends to defend it. Each stage of
  [M6](modules/M6-feature-delivery-pipeline/README.md)'s pipeline gets one
  before the next stage consumes its artifact; Jig's `red-team` skill runs it
  for requirements and architecture documents.
- **Review persona** — one point of view a *red-team review* reads a
  document from, written as a brief: who the reader stands for, what they
  look for, and what a finding from them must carry (a security auditor, a
  reader who knows no engineering terms, …). Not the user personas a PRD
  describes, though some review personas speak for them.
- **Scanner annotation** — a finding a static-analysis tool reports on a pull
  request as a note pinned to a changed line of its check run (a check-run
  annotation), as SonarQube Cloud does. It is neither a review thread, which
  can be replied to and resolved, nor a code scanning alert, which can be
  dismissed: the only answers are a fix, which the tool sees on its next
  analysis, or a recorded reason the finding stands.
- **Miss→lens flywheel** — the improvement loop: an external reviewer or human
  catches what the automated reviewer missed → the miss is classified, filed,
  and reconstructed as an *eval fixture* → a new *lens* is added → validated →
  measured. Generalizes to any evaluable agent behavior.
- **Eval fixture / corpus** — a pinned historical case (exact commit + expected
  findings) that a reviewer or agent is re-run against, turning past misses
  into a regression test for the process itself. A fixture pins the *pre-fix*
  state and joins the blocking corpus only after a live run validates it.
- **Lever** — a durably numbered miss-and-its-answer (`L-NNNN`), filed once and
  referenced forever: a *lens*, an *eval fixture*, and a parity metric all point
  back to it. Numbering is guarded for uniqueness like *ADR* numbers.
- **Audit catalog** — the one list of the *drift-prone areas* no gate fully
  covers, each with an owner, a cadence, the tooling that audits it (or
  `manual`), the date it was last audited and the work it left open. An area
  audited only by hand is tracked there as a gap in tooling. It records the
  health of a repository's code and systems; `/jig:audit` records whether the
  repository has adopted Jig.
- **Drift-prone area** — a part of a repository or its systems that can go
  wrong without any gate failing, such as a diagram that no longer matches the
  code or settings kept in a hosted service. See *drift*.
- **Deep-review tracker** — an optional table beside the *audit catalog* that
  versions the list of dimensions a deep review covers and queues a re-review
  of every area last reviewed under an older version.
- **Harness (agent harness)** — the set of rules, skills and checks a
  repository gives its AI coding agents, plus the tooling that carries a change
  from pickup to merge. The agent supplies the model; the harness supplies
  everything around it. Jig is a harness. See *review harness* for the
  reviewer built on the same idea.
- **Review harness** — an automated reviewer built as prompt *lenses* over a
  reusable engine, not a fixed static analyzer. Split into a repo-agnostic
  **core** (a tool registry of reviewers, a required verify step, and
  containment guards that keep it from flooding a PR or running untrusted code)
  and a repo-specific **config** (which reviewers, which lenses, which posture).
- **Comment-resolution loop** — the discipline that every PR review thread
  reaches a terminal state before merge — **accepted** (fixed here; some
  teams write *addressed*), **rejected** (the reviewer was wrong, with a
  reason), **won't fix** (right, but deliberately declined, with a reason),
  **deferred** (with a filed follow-up), or *moot* — each leaving an audit
  trail. Scope expansion and overruling a human thread stay *HITL*.
  Jig ships it as the `resolve-review-comments` skill.
- **Code scanning alert** — a finding a static-analysis tool (CodeQL,
  SonarQube Cloud, Semgrep, …) reports to GitHub's code scanning, which keeps
  it open until a later analysis no longer finds it or someone dismisses it
  with a reason. On a pull request GitHub also opens a review thread for it, a
  **code-scanning thread**; resolving that thread leaves the alert open, so the
  comment-resolution loop settles both.
- <a id="pr-drive-loop"></a>**PR drive loop** — the procedure that wraps the *comment-resolution loop*
  for unattended work on one pull request. The comment-resolution loop already
  repeats *review rounds* until the reviewers settle; the drive loop runs each
  round as a fresh agent process and adds a *lease* that fences the working
  tree so two agent sessions never reply to the same thread, labels for
  *self-inflicted findings*, checks for findings that appear only in a
  reviewer's summary, repair rounds for red CI and conflicts with the base,
  and round state that survives between invocations. It stops in exactly one
  *terminal state* and never merges. Jig ships it as the `drive-pr`
  skill, and the `do-item` skill starts it when it opens a pull request.
- <a id="round-task"></a>**Round task** — one unit of work a *PR drive loop*
  runs on a pull request between two reads of it: conflict repair, CI repair
  or answering review comments. Each takes a work order naming the exact head
  it applies to and returns a proposal (a patch, review replies) or a typed
  refusal; it never pushes or posts itself, so whatever schedules it (a person's
  local loop, a dispatcher or a hub) publishes the result. One implementation
  serves every scheduler.
- **Attach (a pull request)** — putting a *worktree* on a pull request's head
  before a *PR drive loop* drives it from there: its head branch checked out
  when no other worktree of the clone holds that branch, otherwise its head
  commit checked out on a **detached head** (git's name for a checkout of a
  commit rather than of a branch, since git lets only one worktree hold a
  branch). The drive pushes to the head branch by name either way, and
  records which worktree it drives from so the steps that read a branch name
  find it.
- **Self-inflicted finding** — a review finding on a line one of the pull
  request's own commits last changed, usually a fix from an earlier round. The
  drive labels every finding this way: by the later rounds most findings are
  self-inflicted, and the answer to one is to check the earlier fix's whole
  effect, not just the flagged line.
- **Decline ladder** — the filter that, from a configured *review round*
  onward, makes a finding the triage rubric would accept clear a higher bar
  (severity, category, priority tier) before it earns another fix. It can turn
  an acceptance into a decline, never the reverse, and the bar lives only in the
  repository's `.config/review-triage.yaml`
  ([triage rubric](plugin/skills/resolve-review-comments/references/triage-rubric.md#the-decline-ladder)).
<a id="finding-grounds"></a>
- **Finding grounds** — the four things a finding must show to be treated as
  blocking: **where** (a concrete location), **what** (the code or text
  quoted), **when** (the input, state or sequence that triggers it) and **so
  what** (the consequence a user or operator would see). A finding that cannot
  say what breaks and how is a question, not a blocking disposition. The
  triaging pass records whether the four grounds are present, absent or
  unreadable for every `high` or `blocker` finding, beside the severity it
  read; the round record holds the reading, and the loop-economy report prints
  the grounded share per reviewer with denominators and the simulated effect on
  the ladder. Recording changes no triage outcome,
  ladder verdict, park or exit code, and an unreadable or missing ground never
  lowers a severity silently
  ([M7](modules/M7-pr-lifecycle-review/README.md#core-pieces)).
<a id="one-way-door"></a>
- **One-way door** — a choice that is hard or impossible to reverse once
  shipped: a published interface, a stored format or a migration. A design or
  maintainability concern is advisory unless it concerns a one-way door
  ([finding grounds](#finding-grounds)).
- **Severity format** — how one automated reviewer writes a finding's
  severity: its login, the shape of the field (a bold word, a priority badge,
  one field of a pipe-delimited header) and how its words map onto Jig's
  `blocker`, `high`, `medium` and `low`. Read only from comments that login
  posted; a finding no format reads has an unknown severity, which leaves the
  *decline ladder* inert for it where the repository's review-triage file
  lists `severity` under `fail_open.inert_when_unknown`
  ([severity formats](plugin/EXTENDING.md#severity-formats)).
- **Human-decided span** — a part of a pull request that records a person's
  decision (a "Decided by …" line, a decisions table, an operations follow-ups
  block). A review fix may correct the facts or wording around it, but may not
  change the decided value or add or change a **normative rule** inside it (a
  "must", a limit, an exception, a condition) without that person's approval;
  such a finding is escalated or parked
  ([triage rubric](plugin/skills/resolve-review-comments/references/triage-rubric.md#guardrails)).
- **Terminal state** — one of the named end states a *PR drive loop* stops
  in (converged, pull request merged or closed, round limit reached, waiting
  on a human, …), each reported with a documented exit code, so a script or a
  person can tell from the exit alone what to do next.
- **Re-arm and takeover (of a drive)** — how a *PR drive loop* that
  stopped is picked up again. A **re-arm** starts the drive afresh from its
  saved state once the reason it stopped is gone: a usage limit another
  billing account is not behind, or every decision it parked answered by a
  person. A **takeover** replaces a driver that still holds the drive's locks
  but is stuck (alive with no progress) or dead with nothing left unpushed;
  it is refused against a driver that is making progress
  ([drive-pr](plugin/skills/drive-pr/README.md#picking-up-a-stopped-drive)).
  A person's take-over of a dispatched run is another act, by another
  actor: see [*attach and take-over*](#attach-and-take-over).
- **Round ceiling** — the most review rounds (distinct reviewed heads) one
  pull request may spend under a *PR drive loop*, counted across every
  launch, *re-arm and takeover* (`drive.max_total_rounds`, 8 by default). A
  re-arm never grants rounds past it; reaching it, or the optional
  wall-clock cap, parks the drive for a person, and only that person's
  explicit override raises it, by one round budget
  ([drive-pr](plugin/skills/drive-pr/README.md#the-round-ceiling-and-the-divergence-stop)).
- **Divergence stop** — the *PR drive loop* parking for a person once two
  rounds in a row each raised more new review findings than they fixed, with
  findings still open, not counting the findings the reviewer marks not
  blocking: a sign the fixes create work faster than they settle it, which
  more rounds do not cure
  ([drive-pr](plugin/skills/drive-pr/README.md#the-round-ceiling-and-the-divergence-stop)).
- **Re-drive** — the *dispatcher* starting a *PR drive loop* again on a pull
  request whose drive converged, once that pull request has gone stale: the
  forge reports it in conflict with its base, or its head moved past the head
  the drive verified. It starts once per head, and the drive merges the base
  in or reviews the new head. A converged pull request its base merely moved
  past, still mergeable at the verified head, is left alone. A drive that
  stopped on a conflict it could not repair is re-driven too, once for each
  pair of its pull request's head and its base branch's head, and a person is
  told only if that re-drive stops the same way. So is a stop whose next step
  is the drive's own rather than a person's decision: a stall, a spent
  CI-repair budget or a pass deadline that recurred, once per head; a failure
  while the pull request conflicts with its base, once per pair of heads.
  So is a drive parked on a question for a person whose pull request comes
  to conflict with its base, once per head of the pull request (a base that
  moves is no new attempt), unless it waits on its round ceiling or its
  divergence park, which ask a person whether to drive it on at all: the
  re-drive attempts to merge the base, and
  parks again on the questions still open only when that repair succeeds;
  with repair disabled or spent, an unreadable base or a failed repair it
  stops as a conflicting pull request instead.
- **Recovery budget (of a pull request)** — how many times in a rolling hour
  the *dispatcher* starts work on one pull request again after a stop nobody
  decided: a drive that stopped with no recorded cause, a *re-drive* of a
  recurring pass deadline or of a failure on a conflicting pull request, the
  takeover of a silent driver no launch started whose run its host shows
  ended, and the run again of a follow-up whose session died or that stopped
  on a *routine question*. Every kind counts against the one budget of 3, so
  a stop that keeps recurring ends as a notice to a person rather than a
  loop.
- **Proof week** — the observation a new dispatch runtime runs through before
  it may become a host's default: seven consecutive days and at least 20
  launches on a host that dispatches, with every stage that host enables, and
  that week's outcome log showing the checks the design lists. An operator may
  approve the change on less evidence; each shortfall then stays an open
  observation recorded with the design
  ([plan item 51](design/dispatched-sessions.md#the-proof-for-the-default)).
- **Routine question (class)** — a question a follow-up's headless pass may
  stop on that has one safe answer, so the *dispatcher* gives it without a
  person, in one of these kinds: housekeeping whose safe answer is to keep and
  list, such as a local branch or worktree the pass may not delete without
  asking (`local-leftover`); a step after the merge that only a person can take,
  whose safe answer is to report it as owed (`person-owed`); and the
  follow-up items the pass drafted itself, whose safe answer is to file them
  as drafted (`drafted-items`). The classes are a fixed list in the
  dispatcher's code, each with its **standing answer**; the pass tags its own question with the
  class, and a follow-up that stopped on one is run again once with that
  answer in its prompt. Any other question waits for a person.
- **Follow-up lane** — the *dispatcher's* own allowance for follow-ups: a
  per-tick budget of workspace opens and a cap on how many follow-up passes
  run at once, beside the drive launches' allowance, so a follow-up never
  waits for a drive's launch and a drive's launch never waits behind
  follow-ups. Both share the accounts' slots.
- **Follow-up look-back** — how far back the *dispatcher* looks for
  merged pull requests that want a follow-up: 7 days, from the follow-up
  stage's start where that is later, the same period the hub keeps closed
  work. A merge the host saw and still owes a follow-up stays in view past
  it, from the host's own list of owed merges; only a merge no tick of the
  host saw within 7 days of merging gets no follow-up.
- **Permission mode (of a pass)** — the setting of an agent tool that
  decides which of its actions ask a person first. Claude Code's
  `default` mode asks before most edits and commands; a pass of a *PR
  drive loop* runs with no person at a terminal to answer, so whatever
  would ask is denied instead, writes under protected paths such as
  `.claude/skills/**` among them (the `auto` mode lets a classifier approve
  some of these instead). `bypassPermissions` skips those prompts, though
  explicit ask rules, tools that need a person, and Claude Code's checks
  before removing critical paths still apply, so an unattended call can
  still be denied. It trades the prompts for the instructions the drive
  gives the pass (its push script, its bots-only rule), which steer it but
  do not stop it; only Claude Code's deny rules and hooks still do. A pass
  can then do anything the account running it can, so a host chooses it for
  its own passes, after checking what that account reaches, with
  `drive.pass_args` in its user file
  ([configuration](plugin/CONFIGURATION.md#a-hosts-opt-in-to-bypass)); a
  repository's file cannot set it.
- <a id="drive-ledger"></a>**Drive ledger** — the resumable part of a *PR drive loop*'s saved state
  (its round, what it parked for a person and why, what it replied to and
  pushed, who drove it and when it last wrote), kept as one hidden-marker
  comment on the pull request itself, so a drive started in another clone or
  on another machine resumes where the last one stopped. Across clones it is
  also how a stuck driver is taken over: the new driver posts a **takeover
  claim** on the pull request, the earliest claim wins, and every driver
  reads the claims at each [ledger beat](#ledger-beat) and each round, and stops when a
  newer one is there ([drive-pr](plugin/skills/drive-pr/README.md#where-its-state-lives)).
- **Park and framed decision (of a drive)** — a *PR drive loop* **parks** an
  item when its decision is a person's: it records it and stops counting it
  as live work. A park is reserved for the decision classes of the *HITL*
  registry, and carries a **framed decision**: the question in one sentence,
  each option with what it changes and costs, the recommended option, the
  class, the steps a person must take and what the agent already did. Any
  other decision the agent takes itself and records where a person can
  reverse it
  ([ADR-0010](docs/adr/ADR-0010-parking-is-reserved-for-registry-classes.md)).
  A **standalone park** names no review thread or summary finding, such as a
  CI repair's decision on whether to loosen a rule; it holds the drive for a
  person like any other park.
- **Structural churn** — a *PR drive loop* spending rounds without
  converging while its head keeps moving: one file draws non-blocking
  findings round after round and each fix rewrites it again, or a file
  returns to content an earlier round replaced (A, B, A). The drive's
  **structural-churn brake** parks it under the `structural-churn`
  *decision class* when either happens, so a person chooses whether to ship
  as is, narrow the change or keep driving; a round with a `high` or
  `blocker` finding never counts toward the same-file streak
  ([drive-pr](plugin/skills/drive-pr/README.md#the-structural-churn-park)).
- **Change growth and the growth advisory** — how much a *PR drive loop*'s
  change at a round's head has grown since the head at which the pull
  request became ready for review, by the *size budget*'s counting rule,
  with test lines reported apart. The gate report's **growth advisory**
  (`growthEscalationDue`) raises, changing no state and no exit code, when
  grown non-test lines cross the declared ratio and floor after the
  declared rounds. The *size budget* is rechecked each round; a head that
  crossed it after opening is brought back under, or parked under the
  `scope` *decision class* with the structural-churn park's framed choice.
  The **growth replay** measures the distribution of growth over merged
  pull requests, with cohort metadata, denominators and coverage
  ([drive-pr](plugin/skills/drive-pr/README.md#change-growth-and-the-size-budget-recheck)).
- **Session-framed decision, dispatcher-framed decision** — the *framed
  decision* a need on the dispatcher's line carries when it is not a
  *park*. A **session-framed decision** is the one a dispatched follow-up's
  or pickup's pass recorded with its result when it stopped for a person. A
  **dispatcher-framed decision** is one the *tick* frames for a cause it
  detects itself (a failed follow-up, a stalled pickup, a checkout another
  tree holds, a drive handed to a person, a stuck launch record), from the
  facts that identify it, with a fixed set of options that are steps the
  tick carries out once a person chooses one
  ([design](design/structured-answers.md#every-need-framed)).
- **Question group** — needs on one host's line whose *framed decisions*
  are identical apart from the target each is about: the same act, class,
  question, options and recommended option once the need's own item
  or pull request is replaced. The dashboard's Needs you shows a question
  group as one card, and one answer on it is sent to each target as that
  target's own answer
  ([design](design/need-classes.md#identical-questions-fold)).
- **Durable question identifier** — the identifier of a need's question that
  stays the same across ticks and reloads for as long as the question is open,
  derived from the need's class, target, decision key (a thread park's own key
  included) and occurrence identity rather than from its wording, so two
  questions on one pull request, or one question reopened on the same target,
  never share an identifier and an answer or receipt always names the
  question it replies to.
- **Option version** — the digest of a need's framing (question, options and
  recommended option). A change to any of these produces a new option version,
  and an answer to an older version is refused rather than applied.
- **Evidence gap** — a fact that a record on the dispatcher's line does not
  hold, named with the reason nobody observed it: the checks had no verdict
  yet, a thread was too long for one read, no tick ran. The record's value is
  `null`, never zero or "no", since those say that somebody looked; a view
  shows the reason in its place. A gap beside a value says that an earlier tick
  read it, or that a list is not whole
  ([design](design/dispatch-dashboard.md#a-piece-of-work-and-its-views)).
- **Heavier-first ranking** — the Merge view's order for ready pull requests:
  priority, pickups waiting for that merge, high-risk changed lines, total changed lines
  and time ready, so larger changes land first and smaller ones absorb the
  conflicts ([design](design/dispatch-dashboard.md)).
- **Decision class** — one row of the *HITL* registry, named by a short
  slug (`merge`, `scope`, `human-thread`, …): a kind of decision that must
  stay a person's. A repository lists its classes in
  `autonomy.park_classes`, and a *PR drive loop* may park only under one of
  them (for a review thread, the class the review arbiter ruled for it)
  ([configuration](plugin/CONFIGURATION.md#autonomy)).
- **Structured answer, free answer** — the two forms of a person's answer
  to a *framed decision*. A **structured answer** is a comment whose whole
  answer is `approve`, which chooses the recommended option, or
  `choose <option>`, which chooses
  the option by its name; the pass is handed that option as the decision
  record states it, with any **note** the person added on a `note <key>:`
  line, which binds the pass. A **free answer** is
  anything else, in the person's own words, which a pass interprets
  ([design](design/structured-answers.md)).
- **NFKC (Unicode compatibility normalization)** — the Unicode standard's
  rewriting of text so that characters which differ only in form become
  the same: a full-width `Ａ` becomes `A`, the ligature `ﬁ` becomes `fi`.
  It is the first step Jig takes to normalize a *structured answer* and an
  option's name before it compares them
  ([the steps](plugin/protocol/needs-and-answers.md#answering-a-decision)).
- **Decision model** — the shape of a decision for a person that a *park*
  and a decision sheet share: a **call** is one question with options that
  exclude each other. A park is one call; a sheet is one or more calls, with their
  context ([design](design/structured-answers.md#one-decision-model)).
- **Pick (of an option), guarded pick** — the choice of an option on a
  card, made with a key or a tap, kept in the browser and undoable. Nothing
  reads a pick until the person commits it as an answer. A pick is
  **guarded** when its decision's class is not one the acts table lists as
  Decide, or its option cannot be undone: committing it takes two steps, the
  first showing what it changes and costs
  ([design](design/structured-answers.md#picking-an-answer)).
- **Decision digest, stale answer** — a short hash of a *framed decision*,
  stored when the decision is parked and published in the drive
  ledger. An answer line may end with it, and
  every line Jig offers to copy does; a structured answer naming a digest
  that is no longer the park's is a **stale answer** and does not count, so
  an approval of an earlier framing never settles the one that replaced it
  ([design](design/structured-answers.md#binding-an-answer-to-its-framing)).
- **Resolution receipt** — the record a re-arm writes into the *drive
  ledger* when it unparks an item: the park's key and digest and the time it
  was parked, the answers it consumed, the outcome and the times. The
  dispatcher's tick counts a park as answered from its receipt, and a park
  that left the ledger with none as removed ([design](design/structured-answers.md#showing-what-was-decided)).
- **Disputed answer** — a parked item whose people's latest answers are not
  all the same option with the same notes (two different choices, the same
  choice with differing notes, or a choice beside another person's free
  answer; answers that are all free are not disputed, the item is answered
  and they are handed to the pass). It is not answered and waits, which sets it apart
  from a *stale answer* (naming an earlier framing) and from an item merely
  waiting for its first answer
  ([design](design/structured-answers.md#several-answers-to-one-item)).
- **Attested class** — a *decision class* whose answers count only with
  proof that a person, not a pass posting under their login, gave them
  ([design](design/structured-answers.md#who-may-answer)).
- <a id="pass-trust-boundary"></a>**Pass trust boundary** — the mechanisms
  that hold an unattended drive pass to its limits rather than relying on its
  instructions alone: refusing direct pushes and merges (the
  *drive pass guard* and the POSIX *pass-guard shim directory*), checking
  review-thread resolution, verifying the standalone harness installation
  (and, on `main`'s retired standalone dispatcher, launch records), and
  validating the site's sync record (`website/content-sync.yaml` carries a
  full commit hash and calendar date, and the update script verifies
  `origin/main` first-parent ancestry and date bounds, though a plausible
  hand edit passes those checks) — each with its residual bypasses recorded
  as accepted risks in the
  [mechanism map](plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions).
  It distinguishes those mechanism-backed boundaries from the two accepted
  shared-login risks no mechanism narrows: a pass's shared login does not
  establish that a trusted comment (such as a park answer, drive ledger
  entry, takeover claim, or follow-up marker) or a `Ratchet-Loosen` trailer
  came from a person. On `main`'s retired dispatch dashboard (`v0.442.5`), an
  answer posted from the dashboard's page was likewise trusted as one the
  person posted on the pull request; on `hub-1.0`, Relay's authenticated Hub
  actions replace that browser Send flow.
- <a id="drive-pass-guard"></a>**Drive pass guard** — the pre-tool
  *agent-runtime hook* check that the driver's pass marker switches on for an
  unattended drive pass to refuse direct Git pushes, Git merges, forge
  pull-request merges, and direct `gh api graphql` `resolveReviewThread`
  mutations (plus expanded or piped invocations it cannot inspect), so pushes
  go through `guarded-push.ts`, thread resolution goes through
  `resolve-thread.ts`, and merges stay with a person. Commands from a
  person's own session are outside the guard; it covers Claude Code and Codex
  (when the registered hook is trusted), while runtimes without the hook rely
  on instructions
  ([drive-pr](plugin/skills/drive-pr/README.md#push-hold),
  [mechanism map](plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).
- <a id="pass-guard-shim-directory"></a>**Pass-guard shim directory** — the
  per-pass temporary directory `drive-pr` prepends to `PATH` on POSIX hosts
  for each spawned pass, holding wrapper scripts for those of `git`, `gh`,
  `glab` and `hub` found on the installation-time `PATH` that enforce the
  pass guard's direct push, merge and pull refusal rules outside the pre-tool
  hook (OpenCode passes, custom pass commands, Codex passes without hook
  trust, and script files run inside a pass). A tool missing at installation
  gets no wrapper, so a pass that later installs it into an already searched
  directory reaches it without a shim where no pre-tool hook covers the pass.
  The installation exports `JIG_DRIVE_PASS_SHIM_DIR` and writes a
  configuration file recording the pass's driven pull request, worktree,
  common git directory, remotes and temporary-directory root (recorded on
  native Windows as well, without wrapper scripts). `start-merge.ts` binds
  its exempt merge to that install-time record, while `guarded-push.ts`
  takes its target from the pass's `DRIVE_PR_TARGET` environment value,
  which the pass can change or unset; the remaining same-user and platform
  gaps stay recorded as accepted risks
  ([mechanism map](plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions),
  [drive-pr](plugin/skills/drive-pr/README.md#push-hold)).
- **Autonomy level** — how far an agent may decide without asking a person:
  `attended`, the default, `unattended`, or `wide`, which also takes
  *provisional decisions*. A repository sets it and caps it with its
  ceiling, `autonomy.max_level`; a person's own configuration may choose a
  level up to that ceiling, and `autonomy.off_hours` may set a wider one for
  a drive's passes during the windows of a schedule in the machine's local
  time (**off-hours**). The level changes nothing the *HITL* registry
  reserves. `wide` and off-hours are documented as available only once a
  working repository has validated them
  ([configuration](plugin/CONFIGURATION.md#autonomy)).
- **Provisional decision** — a decision only the `wide` *autonomy level*
  takes without a person, where the review arbiter or `decide` would
  otherwise escalate a call no *decision class* reserves: a review thread
  answered with a reply outcome (`rejected`, `wont-fix` or `deferred`, never
  a fix) marked `**provisional**`, or a `decide` ruling marked so. It is
  recorded on the pull request and reversed by a comment
  from an owner, member or collaborator, after which the drive parks it for
  that person; unresolving the thread alone reverses nothing. It is
  admissible because the merge stays a person's
  ([drive-pr](plugin/skills/drive-pr/SKILL.md)).
- <a id="transparent-follow-up"></a>**Transparent follow-up** — a review bot's comment after a reply the drive
  is holding open until its fix is pushed, which carries no new finding. No
  unquoted line of it opens with an outcome token, and it is either a
  confirmation carrying the bot's confirmation marker, or a chat
  acknowledgement from a bot the effective reviewer-bot list names, carrying
  its chat marker and no severity line of the bot's finding shape, whose
  severity format is known to be its own (one `review.severity_formats`
  declares, or a built-in one; not Jig's format assumed for the configured
  reviewer). A CodeRabbit chat reply must also read as nothing but an
  acknowledgement, because its marker appears on findings too. The effective
  list is `review.bots` when set, an explicit list replacing the known
  reviewer app's default, including an empty list, and otherwise the known
  reviewer app's bot login, when `review.reviewer_app` names an app Jig
  knows. A bot outside the list, or one without a severity format known to be
  its own, gets no transparent chat acknowledgements, while a confirmation
  marker measured on its own comments still applies. A transparent follow-up
  is never triaged or answered, and the held thread resolves over it;
  anything else is a new comment
  ([configuration](plugin/CONFIGURATION.md#review)).
- <a id="ci-hold"></a>**CI hold** — an opt-in label on a pull request that the repository's
  continuous-integration workflows honour: while it is present they skip
  their expensive jobs and a required check fails or is cancelled (the
  *held-head check*); removing it runs every required check again on the
  same head, and only results that started after the removal count. A *PR
  drive loop* applies it between review rounds and removes it at
  convergence. The practice is
  [M13's](modules/M13-pipeline-economy/README.md#7-hold); drive-pr's
  `ci.hold_label` is its driver side.
- **Drive mailbox** — the one way to reach a running *PR drive loop* from
  outside it: append-only files in the working tree into which a person, or
  the session that started the drive, writes a note or a directive, and
  which only the drive answers. A note is context a pass may read; a
  directive (hold the push, pause, stop) is enforced by the drive's own
  scripts, whatever a pass does, and the driver acknowledges each directive
  it acted on. A stop may name a *driver generation*, and then ends that
  driver alone
  ([drive-pr](plugin/skills/drive-pr/SKILL.md#the-drive-mailbox)).
- **Driver generation** — the number a *PR drive loop*'s driver draws when it
  starts, one more than the last driver of the same pull request in that
  clone, which it prints and records in its lock. A *drive mailbox* stop that
  names it ends that driver and no later one
  ([drive-pr](plugin/skills/drive-pr/SKILL.md#the-drive-mailbox)).
- **Review round record** — the one count of a pull request's review rounds,
  one round per distinct head reviewed, kept in the drive's database and
  counted into by a *PR drive loop* and by a review loop run by hand alike, so
  the drive's round budget, its *drive ledger* and the decline ladder's round
  read one number ([records](plugin/RECORDS.md#on-the-machine)).
- <a id="mirror-run"></a>**Mirror run** — the run a continuous-integration workflow makes for an
  event of a pull-request label other than the *CI hold*'s, where labels
  change too often for each event to run real CI: it skips the expensive
  jobs, cancels no other run, and its required check repeats the result of
  the newest real run on the same commit, failing whenever it cannot show
  that result passed
  ([M13](modules/M13-pipeline-economy/README.md#7-hold)).
- **Held-head check** — the step of a required check that fails, or cancels
  its own run, while a pull request carries the *CI hold* label, so a held
  head is visibly not mergeable from the moment the label lands until the
  release; its message names the label to remove. M13's workflow-convention
  lint accepts it in one shape only.
- **Timed-out job** — a continuous-integration job the runner stopped because
  it ran past its time limit (`timeout-minutes` in GitHub Actions). The forge
  reports it `cancelled`, like a job its concurrency group or a person
  cancelled, and only the runner's annotation on its check run ("exceeded the
  maximum execution time") tells it apart. A *PR drive loop* repairs it as a
  failure instead of re-running it, since a re-run stops at the same limit
  ([drive-pr](plugin/skills/drive-pr/SKILL.md)).
- **Required checks** — the continuous-integration checks a repository's
  branch protection requires to pass before a pull request may merge. A drive
  derives them from the protection settings unless the repository lists them
  (`ci.required_checks`).
- **Lease** — a short-lived, renewable claim recorded on disk that says which
  session currently owns a piece of work, such as a pull request's review
  threads. Other sessions read it and stand back; a lease whose holder died
  expires instead of blocking forever.
  A lease may also be granted by a *hub* to a host for a launch or an
  owner duty, renewed by that host's calls and lapsing when they stop.
- <a id="lease-window"></a>**Lease window** — how long a running *drive
  ledger*'s heartbeat may go unrenewed before its driver counts as dead and
  another clone may take the drive over: three [ledger beats](#ledger-beat) (9 minutes) when
  the ledger declares that its driver beats, else the doctor's stall threshold
  (240 minutes by default)
  ([drive-pr](plugin/skills/drive-pr/README.md#how-a-dead-driver-is-noticed)).
- <a id="ledger-beat"></a>**Ledger beat** — a *PR drive loop*'s renewal of its *drive ledger*'s
  heartbeat, every 3 minutes from a timer that runs through whatever the
  driver waits for. A heartbeat that stays unrenewed for the
  [lease window](#lease-window) marks the driver as dead.
- **Process identity** — what a component records so another process can
  later tell whether the recorded one still runs: the machine's **host id**
  (an id that survives a rename and a restart), its host name, the boot it
  ran in, the process id and the process's start time. Judged from the same
  machine, a process recorded before the machine last restarted has ended,
  and so has one whose process id now belongs to a process started at another
  time; one recorded on another machine cannot be checked from here. One
  shared module records and judges it for the *dispatcher*'s *launch
  records*, resource collection's admission tokens and the machine-wide
  locks (the one heavy test runs wait on, and the one over an Orca workspace
  card's comment) and the drive's locks and leases.
  *Avoid*: a bare process id as proof that a holder still runs.
- **Minimum reader** — the lowest schema version a program must know to use
  a database, recorded in the database beside its own version. A change that
  only adds (a table, a column with a default) leaves it where it was, so a
  copy of the program one release behind keeps using a database a newer copy
  changed; a change that alters or removes what older copies read raises it,
  and an older copy then refuses the database and names both versions. The
  dispatcher's wrapper, once its stage has ended, still records the stage's
  exit in such a database while every column it reads or writes after
  its stage is unchanged.
- **Control channel** — the way a person, or the session that started it,
  reaches an agent running unattended without killing it, kept with that
  agent's worktree (in its *worktree scratch*, or in the runner that started
  it). Its **directives**
  (hold the push, pause, stop, resume) are a closed set, enforced by code at
  fixed checkpoints, and a directive that cannot be read counts as in force;
  its **notes** are free text the agent may read and never has to obey.
  `drive-pr` ships one as the drive mailbox, an inbox file in the
  worktree scratch that any sender appends to
  ([M12](modules/M12-parallel-agent-ergonomics/README.md)). *Avoid*: mailbox
  for the general idea.
- **Review Arbiter** — the judgment-only agent the *comment-resolution loop*
  hands a contested finding to when the triage rubric cannot settle it. It
  reads the code, rules fix now, reject, won't fix, defer or escalate, and
  never edits; only an escalation reaches a human.
- **Standing rejection** — the prepared answer to a review finding that
  contradicts a settled project stance: the finding is closed as *rejected*
  with a link to the one place the stance is written, however small the
  asked-for edit. A **standing review stance** is such a stance; the
  instructions reviewers read point to its source and never restate it.
- **Moot (as a resolution)** — the terminal state for a review finding whose
  anchored code no longer exists: deleted or rewritten by a later commit.
  Distinct from *rejected* on purpose — rejected asserts the reviewer was
  **wrong**, moot asserts it may have been **right about code that is gone**.
  Collapsing the two feeds a *miss→lens flywheel* false positives the reviewer
  never committed, training away findings it got right. Still needs a trail
  naming what superseded it.
- <a id="post-merge-stage"></a>**Post-merge stage** — the step after a pull request merges that settles
  what the merge still owes: for each class of residual obligation (the
  tracker state, deferred findings, out-of-tree actions, temporary
  scaffolding, live verification, the next step) it records *owed* (filed or
  done) or *not owed* (with the evidence that settled it). "Nothing found" is
  not evidence
  ([M7](modules/M7-pr-lifecycle-review/README.md#core-pieces)).
- <a id="follow-up-arm"></a>**Follow-up arm** — one class of obligation the *post-merge stage* checks,
  such as the tracker item, deferred findings or live verification, ending
  with one verdict: owed (done or filed), not owed (with a checkable fact),
  pending (it settles by itself, such as a rollout in progress) or unread.
  The plugin's [followup](plugin/skills/followup/README.md) skill runs a
  fixed list of core arms, plus the **repository arms** a repository
  declares in its configuration (an instructions file, a read-only check
  command or a skill), and will not end a run while one has no verdict;
  before the merge it runs them as a preview that carries out nothing.
- **Ops-pending** — the tracker state a merged item waits in while a step a
  person performs outside the code (a setting, a host change, a live check)
  is still owed. The *post-merge stage* moves a merged item there instead
  of to done when it carries the manual-operations label, or when the
  repository's last post-merge state stops there
  ([`do_item.post_merge_state`](plugin/CONFIGURATION.md#do_item)).
- **Declared verdict** — the resolution state written by the author, in a
  machine-readable form anchored to a fixed position in the reply, at the moment
  of replying — rather than reconstructed later from the thread's prose.
  Reconstruction loses acceptances far more often than rejections, so anything
  downstream that counts outcomes inherits that bias.
- **Export adapter** — the small, checked-in translation step between a forge's
  API and a gate's input format. A forge offers an id, a resolved boolean and
  free text; a gate wants a closed set of states. Keeping the mapping in one
  place — including local vocabulary and an explicit "cannot tell" — means it
  can be tested against the gate it feeds, instead of being re-improvised in
  every workflow that calls the gate.
- <a id="review-round"></a>**Review round** — one pass of the review loop: reviewers comment, the author
  resolves, the push re-triggers the reviewers. Because resolving *causes* the
  next round, "no open threads" is not the loop's stop condition; a round that is
  settled — every expected reviewer has reported — with nothing left is.
- **Review object** — the forge's own record of one review of a pull request
  (approve, request changes or comment, with its inline comments and the commit
  it was made on), as opposed to a *sticky comment* an app edits in place. A
  reviewer that reviews through review objects names the commit in the object,
  not in a summary comment.
- **Commit status** — a result a CI service posts against a commit through the
  forge's older status interface: a state, a description and a link to the
  service's own page. A *check run* is the richer newer form, tied to an app,
  with annotations; a CI that posts only statuses has no check run for the
  drive to read.
- **Reviewer evidence mode** — which record of the forge the drive reads to
  learn that the AI reviewer reviewed the head commit: the reviewer's summary
  comment marker, or its latest *review object* together with its check run.
- **Reviewer-evidence contract** — what the drive reads to learn that an AI
  reviewer reviewed the head commit: a check run whose name matches
  `review.reviewer_check_pattern` (from the configured reviewer app, when one
  is named), and either a *sticky comment* that the reviewer's own bot account
  posts, that carries `review.sticky_marker` and that stamps the reviewed
  commit as an HTML comment, `<!-- <review.reviewed_sha_marker>: <commit SHA> -->`
  (and may carry a *skip notice*), or, in the `review_object` *reviewer
  evidence mode*, the commit that the newest *review object* names, or a
  successful or neutral check run on the head when the reviewer posts nothing
  for a push with no new findings. This is completion evidence only: the
  drive reads findings from unresolved review threads, and from summary or
  review bodies only in a format it has a profile for. Any reviewer that
  produces the evidence and posts its findings as review threads works with
  the drive, whoever wrote it
  ([ADR-0027](docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md),
  [drive-pr](plugin/skills/drive-pr/README.md)).
- <a id="failure-title"></a>**Failure title** — a check-run title that says
  the check run ended without its review: it contains one of the whole words
  `did not complete`, `incomplete`, `fail`, `failed`, `failure` or `error`,
  in any case, and nowhere has a phrase that names none, such as
  `No error found` or `0 critical errors`. Such a phrase excludes the whole
  title, so `Review failed without error details` is not a failure title.
  The drive reads a reviewer check run's summary for gave-up words only under
  a failure title, since a review's own summary may quote them
  ([drive-pr](plugin/skills/drive-pr/README.md),
  [round gate](plugin/skills/drive-pr/references/round-gate.md)).
- <a id="reviewer-gave-up-mark"></a>**Reviewer-gave-up mark** — the drive's
  record that the reviewer's check run on the head has completed and says it
  will not retry, in its title or in its summary under a *failure title*. A
  run that has not completed never carries it. Its two fields are recorded
  under different conditions. `reviewer.gaveUp` in the status JSON is `true`
  for such a run whatever its conclusion. `reviewerGaveUp: true` on the stop
  event, beside `reviewerHead`, is recorded only on a `REVIEWER_FAILED` (exit
  `7`) stop whose status read reports a `neutral` conclusion and a full
  40-character head commit: a neutral run that says it will not retry stops
  the drive on its first read when the reviewer has no review of that head. A
  stop on any other conclusion, such as `failure`, records no reviewer
  evidence, even when `reviewer.gaveUp` is `true`. No code in this repository
  reads the stop-event field; it stays in the drive's state and ledger as a
  record
  ([drive-pr](plugin/skills/drive-pr/README.md),
  [round gate](plugin/skills/drive-pr/references/round-gate.md)).
- <a id="managed-review"></a>**Managed review** — a proposed mode in which
  the hosted hub schedules a review and reserves its budget. A separate
  reviewer analyzes the change. The *drive* handles the findings alongside
  feedback from other reviewers.
  See [managed review](design/hub-managed-review.md).
- <a id="sarif"></a>**SARIF (Static Analysis Results Interchange
  Format)** — a published JSON format in which analysis tools report what
  they found and where.
  See [managed review](design/hub-managed-review.md#what-a-reviewer-hands-over).
- **Reference reviewer** — the reviewer Jig plans to ship to implement the
  *reviewer-evidence contract*, so a team with no AI reviewer of its own has
  one to drive against. It is ai-review, planned as `jig-harness/ai-review`
  and not yet published, and it lives in its own repository, never in the
  plugin. It is one implementation of the contract beside the reviewers
  [M7's mappings](modules/M7-pr-lifecycle-review/mappings.md) name
  ([ADR-0027](docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md)).
- **Convergence (review loop)** — the point where a review loop may stop: the
  reviewer completed on the exact head commit, its recorded reviewed commit
  equals that head, and no unresolved thread or *summary-only finding* remains.
  Checked mechanically, not judged by feel ([drive-pr](plugin/skills/drive-pr/SKILL.md)).
- **Sticky comment (reviewer summary)** — the single summary comment an
  automated reviewer keeps and updates on a pull request, found by a marker
  string (`review.sticky_marker`). It carries the reviewer's overall verdict
  and any findings it could not attach to a line
  ([configuration](plugin/CONFIGURATION.md)).
- <a id="sticky-backlog"></a>**Sticky backlog** — the list of findings an
  automated reviewer holds out of inline review and keeps in its *sticky
  comment*, as an encoded list under the `ai-review-backlog` marker, so they
  stay visible from one review to the next until answered. The sticky
  comment is the whole summary; the backlog is only this list of entries,
  each a *summary-only finding* the reviewer either *re-detects* or carries
  forward ([reviewer contract](plugin/EXTENDING.md#sticky-backlog-re-detection)).
- <a id="re-detection"></a>**Re-detection (backlog entry)** — a reviewer
  checking a *sticky backlog* entry again in the review it is writing and
  confirming the finding still holds at the commit it reviewed; it marks the
  entry `re-detected` and records that commit as the entry's last confirmed
  commit. An entry the reviewer forwards from an earlier review without
  checking it again is **carried forward**: it keeps the commit at which it
  was last confirmed, when that commit is known, and says nothing about the
  current head. The drive treats such an entry as unverified, and also a
  `re-detected` one whose last confirmed commit is not both the reviewed and
  the current head; for a
  blocking entry it checks the claim against the head itself before acting
  on it, while an explicitly non-blocking entry needs no answer
  ([drive-pr](plugin/skills/drive-pr/README.md)).
- **Skip notice (reviewer)** — a block in the reviewer's *sticky comment*,
  found by a marker string (`review.skip_notice_marker`), saying it did not
  review a pushed commit, for example because the push left nothing to
  review. The drive reads it to tell a head the reviewer has not reached yet
  from one it will never review
  ([terminal states](plugin/skills/drive-pr/references/terminal-states.md)).
- **Review object (reviewer evidence)** — a pull-request review the forge
  records, naming the commit it was submitted against. Some automated
  reviewers (CodeRabbit among them) record their reviews this way instead of
  in a *sticky comment*, and post none on a push they have nothing new to say
  about; the drive then reads the review and the reviewer's check run
  (`review.reviewer_evidence: review_object`,
  [terminal states](plugin/skills/drive-pr/references/terminal-states.md#a-reviewer-that-submits-pull-request-reviews)).
- **Summary-only finding** — a review finding that appears only in the
  reviewer's *sticky comment*, or in the body of its *review object*, because
  it could not be anchored to a diff line, so it creates no thread. A loop
  that counted only threads would report *convergence* with a real finding
  unanswered; the drive enumerates these and
  answers each with a top-level comment
  ([drive-pr](plugin/skills/drive-pr/SKILL.md)).
- <a id="review-inventory"></a>**Review inventory** — the complete set of a
  review's actionable findings, threads and summary findings together, that
  the hub freezes at one source revision and serves to review work in pages.
  It is bound to the work, head, base, policy and evidence revision. See
  [complete review inventory](design/hub-protocol/catalog-host-and-worker.md#op-host-08--worldread-v-1)
  and [review cases](design/hub-parity/README.md#review-cases).
- <a id="inventory-digest"></a>**Inventory digest** — the SHA-256 digest the
  hub computes over a *review inventory* and its binding; it changes only
  when the inventory or its binding does, and it grants no access. See
  [canonical encodings and digest definitions](design/hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions).
- <a id="reviewer-profile"></a>**Reviewer profile** — the extraction profile
  in force for a review, whose revision keys the required review result: a
  review result from a superseded profile does not satisfy the review. See
  [review cases](design/hub-parity/README.md#review-cases).
- **Precision bar** — the pre-committed threshold of measured precision an
  automated reviewer (or *lens*) must clear before it may be promoted from
  comment-only to blocking. Recorded up front so "advisory forever" is visible.
- **Parity report (parity tracker)** — the periodic measurement of a reviewer
  against oracles (external reviewers, humans): recall, precision, and a
  `missed_blockers` count. Drives whether a *lens* is kept, promoted past the
  *precision bar*, or killed — and whether a vendor can be dropped.
- **Reflection** — the cycle that accumulates end-of-session feedback into an
  inbox and processes it into *proposed* scaffolding changes, which a human
  approves before anything is edited (self-modifying rules stay *HITL*).
- <a id="reflection-store"></a>**Reflection store** — where reflection's records accumulate, shared by
  every repository that reflects into it: an append-only log of findings
  (what a session learned about the scaffolding) and *decisions* about them,
  from which a finding's status is computed. Any store answering the same
  contract (`check`, `append`, `list`, `diagnose`) will do; a folder of files
  is the default.
- **Reflection journal** — a worktree's own file of findings captured as they
  happen and not yet sent to the *reflection store*, so capturing one never
  depends on the store being reachable.

<a id="reflection-class"></a>

- **Reflection class** — the short kebab-case name for the shape of a finding,
  whether it describes a failure or an opportunity to improve, such as
  `missing-guard`. Reflection counts open or deferred findings of the same
  class for the same owner together and uses that count to decide when to
  escalate the recurring problem to a tracker issue.

<a id="class-vocabulary"></a>

- **Class vocabulary** — reflection classes supplied ahead of time through
  `reflection.classes` or `reflection.classes_from`. Reflection merges these
  seeded classes across configuration layers and offers them alongside classes
  from the store. A seeded class with no stored findings appears with a count
  of zero.
- **Unhelpful content** — a kind of reflection finding: instruction text, in
  an instructions file or a skill, that cost an agent context without helping
  it, such as a section it loaded and never used, or one that misled it.
  Recording it beside the failures keeps the cost of always-loaded context
  visible ([reflect](plugin/skills/reflect/README.md)).
- **Owner marker** — the line `Jig owner: <owner>` that reflection writes into
  the description of a class's tracker issue, so the issue says whose it is.
  `<owner>` is `repository:<id>` or `tool:<name>`, with every character other
  than letters, digits and `.:/-` percent-encoded so that the tracker's
  markdown rewrites cannot make two owners read alike. Several repositories
  can share one tracker team and one `pattern:<class>` label; reflection
  attaches a finding only to an issue carrying its own owner's marker
  ([reflect](plugin/skills/reflect/README.md)).
- **Conformance suite** — a set of checks any implementation of a contract
  must pass, run against the implementation itself, so a second
  implementation is held to what the first was tested for.
- **Memory promotion** — lifting a durable lesson from an agent's private,
  per-session memory into git-tracked, shared memory through a review point, so
  it survives the session and reaches other agents.
- **Skill** — a packaged, named procedure an agent can invoke (a review
  checklist, a migration workflow). The unit of codified "how we do this
  here." *Avoid*: command, slash command: `/jig:<name>` is how a skill is
  invoked, not what it is.
- <a id="move-group"></a>**Move group** — a set of *skills* whose execution
  scripts move together, one group per move: a skill's `scripts/` imports
  another group's `scripts/` only through shared code, and nothing in
  `plugin/shared/` imports a skill's `scripts/`. The groups are named in
  `scripts/check-skill-groups.ts`.
- **Skill variant** — an optional identifier that distinguishes one version
  of a *skill*'s procedure from another under the same plugin release. It
  lets usage records compare variants without treating a release as the
  experiment.
- **Pickup delegation** — whether a pickup had another agent implement the
  work, implemented it in its own session, or could not establish which
  happened. The pickup's closing report records this so usage telemetry does
  not infer delegation from subagent transcripts.
- **Reference (skill reference)** — a file a *skill* keeps beside its
  `SKILL.md` (by convention under `references/`) that the agent reads only
  when `SKILL.md` sends it there, so detail costs context only in the
  invocations that need it.
- **Negative trigger** — the part of a *skill*'s description that says when
  not to use it ("not for X; use Y instead"). Only the description is read
  before a skill is chosen, so a negative trigger elsewhere cannot prevent a
  wrong choice.
- **NUL** — the zero byte (`U+0000`), which command-line arguments and many
  text formats cannot represent safely.
- **Exact / judgment section label** — a bold label opening a section of a
  *skill*: **exact** means run the named command as written, **judgment**
  means reach the stated outcome by the means that fit. Not yet a rule
  ([M0](modules/M0-instruction-architecture/README.md#status)). *Avoid*:
  confusing **judgment** here with the *Judgment tier*, which is a *model
  tier*.
- **Rule (conditional rule)** — an instruction file that loads into agent
  context only when files matching its path patterns are being edited — the
  scoped counterpart of an always-loaded instruction file.
- **Scout** — a small, cheap agent (fast model, read-only) sent ahead of
  implementation to gather facts; part of tiered model routing (expensive
  models decide, cheap models explore).

<a id="model-tier"></a>

- **Model tier** — the cost class of model an agent or
  skill runs on, named by role: *Judgment*, Strategic, Execution or *Scout*;
  it is not chosen from how important the job sounds.
  It is declared at one of the
  [model routing policy](modules/M0-instruction-architecture/reference/model-routing-policy.md#declaration-points-and-the-baseline)'s
  declaration points, and nowhere else (a *declaration point* is a surface
  where a model's tier may be written and checked; the policy lists them, and
  the layer-specific record of a Judgment admission and its baseline is a
  separate source). In agent and skill metadata (and a
  skill's judgment-pass setting) the tier follows from the model pin, a
  *family alias*; a separately declared tier is checked only where the
  metadata carries one. The routing configuration's model table is a
  further declaration point: it declares no pin, but names per runtime the
  model each *complexity tier* runs on, a family alias or an exact model
  identifier; on a runtime with a list of known families, the configuration
  loader refuses one whose tier it cannot tell. A model the dispatcher or a
  skill passes from that table fills only a model field an agent's or a
  skill's definition leaves open, so it never overrides a pin. For one
  runtime, every surviving declaration of the same family or exact
  identifier — from `routing.model_tiers` or its older spelling
  `routing.family_tiers` — must agree on its tier; conflicting
  declarations are refused. A listed family alias or release identifier uses
  the plugin's known-family classification without a declaration. When both
  declaration keys name the same model with the same tier, the modern key's
  reason wins. The catalog's Scout restriction still applies. *Avoid*: model
  level (a *maturity level*
  is something else).
<a id="model-profile"></a>

- **Model profile** — what Jig knows about one language model: its limits,
  the effort levels it takes, its price at each supplier, its public scores
  and what it is good and bad at, each fact with its source and the day
  somebody read it. It informs the person who picks a model and never
  chooses a *route* itself; the *model tier* shown beside it comes from the
  families list. *Avoid*: confusing it with a harness profile, which says
  how one agent program is driven
  ([design](design/agent-routing.md#model-profiles)).
- **Route** — the agent, *complexity tier* and reasoning effort chosen for the
  implementer of one piece of work at its pickup; derived from the item's
  *work type*, size, *flag labels* and the *change-area catalog*'s flags and
  mandatory reviews, by rules a repository keeps as data, with the rule behind
  each part, the source (the rules, or the person who chose instead, whose
  choice always wins) and whether it was applied recorded on the pull request
  ([design](design/agent-routing.md)).
- <a id="complexity-tier"></a>**Complexity tier** — how hard one piece of work is, for its *route*; it is not chosen from how important the job sounds:
  simple, standard or complex, derived from its *work type*, its size and
  the flags a repository marks complex at any size (a migration, an API
  change). Each tier maps to a model per agent tool, by default Sonnet or
  OpenAI's Terra for simple and standard work and Opus or Sol for complex
  work. Never asked of a model and never written on the item. Not a *model
  tier*, which is a model's cost class
  ([design](design/agent-routing.md#complexity-tiers)).
- **Judgment tier** — the narrowest *model tier*: the top reasoning model,
  admitted only for a *decision layer* that is judgment-only, low-volume and
  high-leverage, and that a mechanical rule already tried and failed to
  settle.
- **Decision layer** — the one contested call inside a larger procedure, split
  out so that it alone runs on an expensive *model tier* while the evidence
  gathering and ranking around it run on cheaper ones. The unit the *Judgment
  tier* is assigned to, rather than a whole skill or agent.
- **Family alias** — a model name that selects a model family rather than
  one release (`opus`, `sonnet`). A pin written with it ordinarily resolves to
  the family's current release, though not always: a session already on an
  older release of that family, or a third-party provider's mapping, can
  resolve it to an older one
  ([resolution exceptions](modules/M0-instruction-architecture/mappings.md#family-aliases-and-pins-in-claude-code)).
  A versioned model id freezes the pin instead.
- **A/B baseline** — the cheaper model a premium model assignment is compared
  against, recorded in its own field next to the assignment: as a family
  alias with the planned comparison until the comparison runs, then with the
  exact release that was measured. It is what a downgrade returns to; it is
  never itself a pin.
- **Cost per completed task** — what a piece of agent work costs from start to
  a finished, accepted result: every token stream billed, every turn, retry
  and review round. The measure a move between *model tiers* on cost grounds
  must compare; list price per token is not it.
- **Model roster** — the list of which agent or skill runs on which *model
  tier*, generated from their metadata and checked for drift, never kept by
  hand.
- **Auditor** — Jig's runnable assessment: parallel surveys of a
  repository, stack detection, per-module maturity scoring, and a prioritized
  recommendations report, recorded in the audited repository so a re-run
  reports what changed. Runs as the `jig` plugin's `/jig:audit`; see the
  [audit skill](plugin/skills/audit/README.md).
- **Audit record** — the file (`.config/jig-audit.yaml`) in which an audit
  leaves what it found in the audited repository: the plugin version, date and
  commit, each maturity criterion's score with its evidence, and the
  recommendations the team declined, each with a reason and a condition for
  revisiting it. The next audit compares against it.
- **Audit sheet** — the self-contained HTML page an audit ends in, rendered
  from the *audit record* and a *report source* (the agent's JSON summary,
  recommendations, drift and what it examined): the maturity map against the
  team's profile, the moves to start with, and a choice per recommendation
  that the team copies to an agent as one block of decisions
  ([audit sheet](plugin/skills/audit/references/report-sheet.md)).
- **Popover** — a small panel beside a mark on a page that explains it in
  plain words, shown while the pointer rests on the mark or the keyboard
  focus is on it, and hidden again on Escape. The *audit sheet* gives one to
  each criterion's mark in its maturity map and to each module's chip.
- **Audit guide** — the part of the *audit sheet* that explains Jig to a
  reader who has never met it: the idea and the enforcement ladder, the
  modules, the profiles and their targets, how the audit works and how to
  read the sheet. It is one section of the same file, which the sheet's
  script opens as a view of its own.
- **Uncovered gap** — a maturity criterion within the target of the team's
  profile that does not meet its bar, which no recommendation of the audit
  moves, no held decline and no *left on purpose* entry leaves on purpose.
  The *audit sheet* marks and lists each one, so every gap is either
  addressed or visibly left.
- **Left on purpose** — a gap within the target that the auditor chose not
  to recommend work for now, listed in the *report source* with the reason
  and when to revisit it. The *audit sheet* shows it in its own list rather
  than as an *uncovered gap*. Unlike a decline, the team did not decide it.
- **Not examined** (audit) — the score of a maturity criterion beyond the
  target of the profile the audit was run for, which the audit chose not to
  examine so its effort goes to the criteria the target asks for. It meets no
  bar, is never a gap, and a later audit reports it as examined rather than
  as fixed.
- **Applied recommendation** — a recommendation carried out after the audit
  that made it, in the same session or later, marked in the *report source*
  with the pull request or commit that applied it. The *audit sheet* shows it
  as done and asks for no decision on it; the *audit record* still scores the
  commit it audited.
- **Explored profile** — a profile the *audit sheet* is rendered against to
  see how the repository would read under it, without changing the profile
  the *audit record* holds. The sheet labels it explored, not recorded.
- **Alternative profile** — the other profile the facts could support when
  they sit near a boundary (deploys, but one person commits), which the
  *audit sheet* shows beside the suggested one with how many modules would
  be at their target under it.
- **Profile signal** — an observed fact suggesting a project has outgrown
  the profile it aims for, such as more contributors, a new deploy
  environment or a compliance document. The *audit sheet* shows it beside the
  profile as a reason to revisit that choice, never as a finding.
- **Conditional target** — a level a *profile* asks of a module only when
  the team says a stated condition holds ("several agents work the repository
  in parallel workspaces"), because the need depends on how the team works,
  not on its size. The *audit record* lists the ones that apply
  (`profile_conditions`), and the *audit sheet* lets the team tick them.
- **Calibration note** — what an audit prints when the team says one of its
  judgements is wrong: a recommendation, or a criterion's score. It gives the
  criterion's statement, recorded score and evidence beside the team's note,
  for the agent to re-examine; the score itself is never changed by it.
- **Trend** (audit) — each module's maturity level across the audit records
  a repository committed over time, oldest first, shown in the *audit sheet*
  for the modules whose level changed.
- **Probe** — a precondition of a maturity criterion that a script can test
  from the repository's files ("some CI configuration exists"). When it does
  not hold the criterion is scored absent without further judgement; when it
  holds, an agent still judges the criterion itself.
- **Backflow** — the standing rule that lessons learned in the repositories
  that use Jig flow back into it (and Jig's improvements flow
  out to them), keeping both honest.
- **SOLID** — five object-oriented design principles: single responsibility,
  open–closed, Liskov substitution, interface segregation and dependency
  inversion. A review can check code against them.

## Runnable tooling

- **Lingering** — a systemd setting that starts an account's service manager
  at boot and keeps it running after the account logs out. A dashboard
  installed as a user job needs it to remain available without a login
  session. See [dashboard availability](plugin/README.md#the-dispatcher).

<a id="systemd-drop-in"></a>

- **Drop-in** (systemd) — a `.conf` file whose settings systemd applies over
  a unit file, so a host can change one setting without editing the unit. The
  usual place is the unit's own `<unit>.d/` directory; systemd also reads
  type-wide and dash-prefix directories such as `service.d/`. A drop-in can,
  for example, replace a service's `ExecStart=` (the command it runs) with a
  wrapper that resolves a secret before starting the command. A timer only
  schedules; the command it runs is the service's, so the drop-in that
  changes the command belongs to that service. Jig installs each timer with a
  service of the same name, and its dispatch wake reads that service with its
  drop-ins applied, so the tick it starts runs as the timer's would.

- **Wake and waiter** — A wake asks a reader to run sooner after a command
  writes a request. The request record remains authoritative: losing the
  wake only delays reading it until the next scheduled run. A waiter is the
  temporary process that groups wakes for one target, waits for the minimum
  spacing between runs, and starts the reader. It exits when no wake is
  pending or its attempt bound is reached. Jig's dispatch wake asks for a
  repository's dispatcher tick; the dispatch request and the wake's pending
  files serve these different purposes.
- **Change probe** — a small, frequent check of a service (the forge, which
  hosts the repositories and their pull requests, or an issue tracker) for
  what changed since it last looked, so a scheduled reader runs soon after a
  change rather than at its next full run, without the service having to
  call in. On `main`'s retired standalone dispatcher (`v0.442.5`), Jig ran
  one probe per service, each on its own timer inside its *probe share*: the
  forge probe ran one search a minute by default over every dispatched
  repository (one per forge account on a host serving several) and woke only
  the ticks of repositories where a pull request, check, or served issue
  changed; Linear's probe checked each served tracker scope once a minute
  and woke every repository in a scope that changed, starting nothing when
  nothing changed. On `hub-1.0`, the hosted hub replaces per-host probe
  timers with webhook-driven intake and reconciliation loops.
- **Sweep and what started a tick** — on `main`'s retired standalone
  dispatcher (`v0.442.5`), the sweep was the scheduled tick run by its timer
  over every repository to catch what a wake or a change probe missed. Each
  tick recorded what started it (`startedBy`): `sweep`, `command` (a person
  or a script ran it), a change probe by its service (`probe:forge`,
  `probe:linear`), the local loop (`local`), or a wake by who asked for it
  (`wake:send`), or several when multiple arrived within the wake's minute.
  Each launch kept the value of the tick that started it rather than the
  tick that saw it end. On `hub-1.0`, tick starter provenance and timer
  sweeps are retired with `plugin/dispatch/`.
- **Sweep count** — on `main`'s retired standalone dispatcher (`v0.442.5`),
  the count of launches the sweep started over a week that no wake, probe,
  or local-loop tick had already brought (reading the repository after the
  change and before the sweep), used as evidence for lengthening the host
  timer's sweep interval by hand. On `hub-1.0`, the hosted hub replaces host
  timer sweeps with webhook-driven intake and fixed reconciliation loops.

- **Plugin** — an installable bundle of skills and other agent extensions
  that an agent tool loads in every session. Jig ships its skills and
  its review agent as one plugin you install once per machine user in Claude Code
  or Codex. [Antigravity CLI](plugin/README.md#antigravity-cli) converts the
  skills for interactive sessions; contested findings use the installed arbiter
  rubric because its review agent is Claude Code-specific.
- **Command-line interface (CLI)** — a program operated by typing commands in
  a terminal rather than using a graphical interface.
- **Turn budget** — the number of agentic turns (API round-trips: one request
  to the model and its reply, which may hold several content blocks) an agent
  runtime allows one prompt before it aborts the session outright, with no
  handoff written. The plugin's turn-budget guard, an *agent-runtime hook*,
  counts the round-trips off the transcript and tells the agent to wrap up
  within a margin of the cap.
- **Shared code (`plugin/shared/`)** — the plugin's code that more than one
  skill uses: the configuration reader, the process runner, the
  command-line boundary, the logger. Skills import it by relative path; it
  imports nothing from a skill.
- **Command-line boundary** — the one wrapper around a script's entry point
  that turns its result or failure into an exit code and a message, so every
  script reports failures the same way.
- **Record envelope** — the fields a record Jig keeps carries to say what
  it is, whatever its medium (a file on the machine, a file in the working
  tree, a hidden comment on the forge or the tracker): its kind, its kind's
  schema version, its key (what it is about), who wrote it, when, and for a
  record rewritten in place its generation. A reader checks the envelope
  against a strict form before it reads the rest, which is data and never a
  command
  ([plugin/RECORDS.md](plugin/RECORDS.md)).
- **Replication revision** — the counter a host keeps, per *incarnation*, to
  order what it reports to a *hub*: it advances whenever the host observes a
  record body that differs from the one it last reported for that record, so
  it orders the host's observations even when two writers left different
  bodies at the same generation. The hub replaces a stored record with a
  report of a higher revision and refuses a lower one as a stale replay; the
  record's own generation is kept for display and never decides the
  replacement
  ([design/control-plane.md](design/control-plane.md)).
- **Records registry** — the one list of every kind of record the plugin
  keeps, with where each lives, who writes it and its schema version
  (`plugin/shared/records/registry.ts`). A gate fails a hidden marker, a
  tagged drive state family or a SQLite table declaration the code names
  that the registry does not hold. Review keeps arbitrary file-backed
  records and dynamically assembled names in the inventory
  ([plugin/RECORDS.md](plugin/RECORDS.md)).
- **Jig Protocol** — the one statement of each contract Jig's parts and the
  programs outside its skills share (a drive's exit codes, the records Jig
  writes, the labels and comment markers it reads, the commands a repository
  supplies), one *Protocol chapter* per contract in `plugin/protocol/`. Its
  values are generated from the code and a gate fails the build when a
  chapter and the code disagree; only the meaning of each value and the
  chapter's prose are written by hand
  ([Protocol chapters](plugin/protocol/README.md)). *Avoid*: spec, specification
  (a spec is what a work item links).
- **Rule matcher** — the one piece of the plugin that decides whether a rule
  in a repository's configuration matches a tracker item or a change, for
  every field that selects something (a base branch, a review gate, an
  agent) by their facts: the item's labels, title or size, the paths the
  change touches. A rule lists values per fact and matches when any one of
  them does; each field says whether the first matching rule decides or
  every one applies. Its *Protocol chapter* is *Rule matchers in
  configuration* ([plugin/protocol/rule-matchers.md](plugin/protocol/rule-matchers.md)).
- **Protocol chapter** — one contract's part of the *Jig Protocol*: a status
  line with its own version, prose written by hand, and generated sections
  listing every value with its meaning. A **stable** chapter only grows
  within one version: a withdrawn value stays listed as a tombstone and is
  never reused, and a change that breaks this raises the version. A **provisional** chapter names the plan item that still moves it,
  and becomes stable when that item is finished.
- **Held restatement** — a copy of a contract's values that stays in a skill
  or a document, where an agent acts on the value in the middle of a step,
  and that the chapter's gate checks against the code. Every other
  restatement of a contract is a link to its *Protocol chapter*.
- **Launch guard record** — the files `jig gc` and Jig's plugin for Orca
  leave each other under `~/.local/state/jig/orca-guard/`: gc's admission
  for a worktree it is removing, the plugin's marker for each agent launch
  it lets through, and the plugin's heartbeat. The plugin refuses a launch
  into an admitted worktree; gc keeps a worktree with a recent marker, and
  trusts the guard only while the heartbeat is fresh
  ([packages/harness/src/gc/README.md](packages/harness/src/gc/README.md#the-launch-guard-record)).
  *Avoid*: guard record, Orca guard record.
- **Forge claim** — a comment a script posts on a pull request to say "this
  is mine to do" (a driver taking over a drive, a run following up a merge,
  a driver announcing a head safe to merge), carrying a *record envelope*
  whose key names what it claims. Every kind is posted, read back and
  decided by one module (`packages/harness/src/shared/records/forge-claims.ts`) under one
  rule: of the trusted claims on one key, the earliest comment wins (a
  takeover claim whose owner never acted lapses after the [lease window](#lease-window)), and
  a later claimant stands down. The forge cannot create
  a comment only if none exists, so the claim is read back after posting and
  checked again before each act it guards
  ([plugin/RECORDS.md](plugin/RECORDS.md)).
- **Launch claim** — the *forge claim* a host dispatching a repository
  posts on a pull request for one launch of its drive (a re-arm, a
  *re-drive*, an arm or a takeover), on the attempt after the latest, so no
  other host launches it twice; once the launch ended, the same host writes
  how it ended onto the same comment
  ([plugin/protocol/forge-claims.md](plugin/protocol/forge-claims.md)).
- **Merge-ready announcement** — the *forge claim* a *PR drive loop* posts
  on a pull request to say that one head is converged, green, mergeable and
  clean, kept only while that holds and withdrawn when it stops holding; of
  the announcements of one head the earliest stands
  ([plugin/protocol/forge-claims.md](plugin/protocol/forge-claims.md)).
- **Shared records** — what a host dispatching a repository publishes so
  that another host dispatching the same repository can read it: which host
  holds a launch, and how the launch ended. On the forge, each is a *forge
  claim* on the pull request the launch concerns, its end written onto the
  same comment by the host that made it; a pickup's is the tracker claim
  `do-item` makes. One host owns each repository's notifications, labels,
  history rows and board, so each is written once. They coordinate launches
  and never authorize an act a person takes
  ([plugin/RECORDS.md](plugin/RECORDS.md)).
- **Lifecycle verb (of the `jig` command)** — a command of the *standalone
  harness*'s `jig` command that keeps the installed set and the command itself
  in place rather than doing a tool's work: `jig install`, `jig uninstall`,
  `jig upgrade` and `jig doctor`. Machine tools such as resource collection
  (`jig gc`) are commands of the same harness. The plugin has no `jig`
  command.
- **Type guard** — a function that checks at run time that a value has a
  given shape, and tells the type checker so when it does. Data read from
  outside the program (JSON, a configuration file) is checked by one before
  it is used.
- **Standard error (stderr)** — the output stream a program writes its
  diagnostics to, separate from standard output, which carries its result.
- **Stack trace** — the list of function calls that were in progress when an
  error was raised, innermost first; it shows where a failure happened.
- **Log level** — how severe a log line is (error, warn, info, debug). A
  program set to one level writes the lines at that level and the more
  severe ones, and leaves out the rest.
- **Marketplace** — a catalog an agent tool installs plugins from; usually a
  Git repository with a manifest listing its plugins. This repository is its
  own marketplace.
- **Dark factory** — a delivery loop that runs with nobody watching: work is
  picked up, implemented, reviewed and driven to its merge decision by agents,
  and a person is involved only at the decisions the *HITL* registry reserves.
  Jig is built toward one; the merge stays a person's.
- **Provisional decision** — a decision an agent takes under the `wide`
  *autonomy level* because nobody is there to ask, marked as such where it
  is taken, so a person can reverse
  it before the merge. Under `wide`, a drive that parked re-arms once every
  unanswered item is provisionally decided, where the item's class allows
  it ([configuration](plugin/CONFIGURATION.md#autonomy)).
- **Consumer overlay** — a repository's own values for a shared procedure,
  such as its gate command and reviewer names, kept in
  `.config/jig.yaml` and read by the procedure when it runs.
  The procedure stays shared while the values belong to the consumer. Every
  field is in [plugin/CONFIGURATION.md](plugin/CONFIGURATION.md).
- **Composer** — a repository's own short script that runs a Jig tool's
  library with that repository's values where configuration cannot express
  them: extra catalog fields, extra outputs, its own validation policy. The
  tool stays shared; the composer holds only what is the repository's
  ([change-areas](plugin/skills/change-areas/README.md#a-composer)).
- **JSONL (JSON Lines)** — a text format with one complete JSON value per
  line. Appending a record is appending a line, and a reader can process the
  file line by line, so it suits logs that only grow.
- **Front matter** — a block of `key: value` lines between two `---` lines
  at the very top of a Markdown file, holding facts about the file rather
  than its text, such as a change note's `release:`.
- **Common Changelog** — a stricter changelog format than Keep a Changelog
  ([common-changelog.org](https://common-changelog.org/)): written at
  release time, no Unreleased section, the change types `Changed`,
  `Added`, `Removed` and `Fixed`, and every entry one line with a reference
  to the change and its authors (which a project with one contributor may
  leave out).
- <a id="ruleset"></a>**Ruleset** — GitHub's set of rules for a branch or tag (a pull request
  required, checks that must pass, no force pushes), with a list of
  *bypass actors*: the people, teams or apps allowed past the rules. The
  older branch protection grants its exceptions one rule at a time (who may
  push, who may skip the required pull request); a ruleset's bypass actor
  passes every rule in that ruleset, so rules an actor must not pass go in a
  ruleset that does not name it.
- <a id="ruleset-attestation"></a>**Ruleset attestation** — an operator's
  recorded statement that nobody may bypass a GitHub *ruleset*: the ruleset's
  number and the time of its last edit, written down after reading its bypass
  list with a credential that may edit it. GitHub hides that list from every
  other credential, so a reader of a [source binding](#source-binding)
  registry relies on the attestation instead. It stops counting once the
  ruleset shows a later edit. See [the GitHub registry](packages/hub/src/core/source-bindings/README.md#who-may-bypass-the-ruleset).
- **GitHub App** — an identity an organization creates for automation, with
  only the permissions it is given and on only the repositories it is
  installed on. A workflow mints a token for it that lasts an hour, so no
  person's credential is stored.
- **Deployment environment** — a named set of secrets in a CI system that
  only some branches may use; GitHub Actions calls it an *environment*. A key kept in an
  environment restricted to `main` cannot be read by a workflow running on
  any other branch.
- **Composite action** — a GitHub Actions action whose `action.yml` combines
  several steps into one, used like a single step. A workflow uses one from
  its own repository by path (`uses: ./path`) or from another repository
  with `uses: owner/repo/path@ref`; GitHub then fetches it at the pinned
  ref, so a workflow can run that repository's scripts without checking it
  out.
- **App manifest** — a file describing a *GitHub App* (its name, its
  permissions, whether it has a webhook) that GitHub turns into a new App
  when a person posts it, so the App is created with exactly the
  permissions written down rather than ones picked by hand.
- <a id="web-app-manifest"></a>**Web app manifest** — a small JSON file a page names so a phone's browser
  can offer to install it as an app: it gives the app's name, start address,
  colours and icons. Unrelated to an *App manifest*, which describes a
  *GitHub App*.
- <a id="maskable-icon"></a>**Maskable icon** — an app icon drawn to fill a full square, with its mark
  kept near the middle, so a launcher that crops icons to its own shape (a
  circle, a rounded square) does not cut the mark off.
- **Forced colours** — an operating system's high-contrast mode, in which
  the browser replaces a page's colours with a few system colours the
  person chose. A page that tells things apart only by colour loses the
  difference there, so it keeps shapes and borders that still show.
- <a id="indexeddb"></a>**IndexedDB** — the database a browser gives each
  site for its own pages, written in transactions that either finish or leave
  nothing. Relay keeps its last confirmed list of work there so that a page
  started again shows it at once; the browser may remove it under storage
  pressure, and Safari removes it after 7 days of browsing without a visit
  unless the page is installed.
- <a id="service-worker"></a>**Service worker** — a script a browser starts on demand, apart from the
  page itself, to handle events such as network requests when offline or
  incoming push messages; the browser stops it whenever it has nothing to
  handle. Relay registers a cache-safe worker on tokenless secure origins that
  caches only icons and immutable content-hashed static files, bypasses every
  page, feed, API call and credential, can be switched off permanently from the
  Hub, and shows a plain offline notice when the Hub is unreachable.
- <a id="progressive-web-app-pwa"></a>**Progressive Web App (PWA)** — a web application with a *web app manifest*,
  launcher icons and a *service worker* that a phone or desktop browser can
  install onto the home screen in its own window without an app store.
- <a id="web-push"></a>**Web Push** — a browser standard that lets a server wake a subscribed
  device's *service worker* through the browser vendor's push service (Apple,
  Google or Mozilla) to show native notifications without a native app binary
  or a central push relay.
- <a id="vapid-voluntary-application-server-identification"></a>**VAPID (Voluntary Application Server Identification)** — a per-hub
  asymmetric key pair (ECDSA P-256) used to sign *Web Push* requests so each
  self-hosted hub authenticates directly to browser push services without
  shared publisher credentials.
- <a id="dns-pinning"></a>**DNS pinning** — resolving a remote host name once,
  checking every returned IP address against egress rules (blocking loopback,
  private, link-local, carrier-grade NAT and cloud metadata ranges), and
  opening the TLS socket directly to that checked IP with Server Name
  Indication (SNI) verification so a second lookup cannot rebind the connection
  to an internal address.
- <a id="content-security-policy-csp"></a>**Content Security Policy (CSP)** — a browser response header telling the
  page which scripts, workers, connections, frames and manifests it is
  allowed to load, so injected content cannot run code or leak credentials.
- **Release pull request** — a pull request holding a release step's
  commit (the changelog section and the moved version), regenerated by CI
  after each merge and merged by a person, for a repository whose
  integration branch lets no automation push past its rules.
- **Releasing commit** — the commit on the integration branch that released
  a version: the first on the branch's own (first-parent) history whose
  changelog has that version's heading. Its tag goes on that commit once
  its own required checks pass, and on no other.
- **Release channel** — a named address that machines install a released
  artifact from, which moves to a new version on its own schedule: one
  channel takes every version as it ships, another only the versions that
  proved themselves on the first. A machine follows a channel and receives
  its updates, where a pinned version receives none. npm's dist-tags
  (`latest`, `next`) are channels; Jig's plugin has `latest` and `stable`
  ([plugin/README.md](plugin/README.md#release-channels)).
- <a id="early-release"></a>**Early release** — a release that CI makes by
  itself, at most once a day, and that the `latest` *release channel* carries.
  A person later promotes one of them, unchanged, to `stable`. Jig plans its
  releases this way ([design](design/releases.md)).
- <a id="compatibility-period"></a>**Compatibility period** (planned) — how much older
  than its *hub* a machine's release may be and still get work: 8 weeks,
  counted between the dates of the two releases
  ([ADR-0040](docs/adr/ADR-0040-a-hub-works-with-older-machines.md)).
- <a id="spare-signing-key"></a>**Spare signing key** (planned) — a
  second key that every installation trusts from its first day and that signs
  nothing in normal times. Kept offline, it can withdraw and replace the main key
  if that one leaks.
- <a id="key-change"></a>**Key change** (planned) — a numbered, published file,
  signed with the *spare signing key*, that replaces the keys Jig's releases are
  signed with and names the earlier releases that still count
  ([design](design/releases.md#two-keys)).
- <a id="withdrawal-notice"></a>**Withdrawal notice** (planned) — a small signed
  file that names releases nobody should install or run any more, and why. It
  reaches every *release channel* at once
  ([design](design/releases.md#withdrawing-a-release)).
- <a id="evergreen"></a>**Evergreen** (planned) — a setting of a *hub* that
  keeps the hub and the machines that allow it on the newest release of one
  *release channel*, without anybody starting the updates
  ([design](design/releases.md#evergreen)).
- <a id="updater"></a>**Updater** (planned) — a small service beside the
  *dispatcher* or the *hub* that replaces its programs with a signed release and
  returns to the previous ones when the new ones fail
  ([design](design/releases.md#how-a-machine-catches-up)).
- <a id="build-record"></a>**Build record** — a signed statement that GitHub
  keeps about a file, naming the workflow and the commit that built it. GitHub
  calls it an artifact attestation. It is *provenance* for a file that no
  package registry holds.
- **Git tree id** — the hash git gives what it records of a folder: each
  file's path, git mode (a plain file, an executable one by its owner's
  execute bit, or a symbolic link) and bytes, so changing any of those changes
  it. Other permission bits and empty folders are not recorded. Two folders
  with the same tree id hold the same recorded files.
- **Released copy** — an installed plugin copy whose recorded files are those
  the agent tool's `jig` marketplace holds: its git tree id equals the
  `plugin` folder of the marketplace clone's current commit (a *release
  channel* commit, the tag a pin names, or `main`) or of a commit in the clone
  that records the copy's version, which no rollback has withdrawn.
- **Trusted publishing** — publishing to a package registry without a
  stored token: the registry is told once which repository and workflow may
  publish a package, the publishing job proves it is that workflow with a
  short-lived identity token from its CI provider (OpenID Connect), and the
  registry returns a credential that expires within minutes. npm, PyPI and
  crates.io offer it.
- **Provenance** — a signed, public record a package registry keeps beside
  a published version, naming the repository, commit and workflow that
  built it, so anyone installing it can check where it came from. A
  publish attestation, such as PyPI's, is narrower: it names the workflow
  that uploaded the file, which proves where it was published from, not
  where it was built.
- **Software bill of materials (SBOM)** — a machine-readable list of the
  components a released artifact contains, each with its name and version,
  so a vulnerability scanner can tell whether the artifact holds an
  affected version without rebuilding it. CycloneDX and SPDX are common
  formats; a tool generates it from the lockfile or the built
  artifact.
- **Preview package** — a package built from a pull request's commit, so a
  consumer can install and try the change before it merges. It is not a
  release: no changelog entry, no version the release step chose, no tag,
  and it moves none of the release channels; one published to the
  registry gets a channel name of its own that no release uses.
- **Promotion** — moving a version from a release channel that takes every
  version to one that takes only proven ones, once a written rule holds (a
  time on the first channel, checks green, no open regression). A
  **rollback** moves the channel back to a version it carried before.
- **Soak** — the time a version must spend where some machines run it before
  it is promoted, so problems its tests missed surface first.
- **TOML (Tom's Obvious, Minimal Language)** — a configuration file format of
  `key = value` lines grouped under `[section]` headings. Python projects
  (`pyproject.toml`) and Rust crates (`Cargo.toml`) keep their name and
  version in it.
- <a id="configuration-layer"></a>**Configuration layer** — one source of configuration values, read in a
  fixed order so a later one overrides an earlier one: a person's own file
  for every repository, then the repository's *consumer overlay*, then
  environment variables for one run. Sections merge field by field; any
  other value replaces the earlier one whole.
- **Configuration schema** — the machine-readable list of every field the
  consumer overlay may hold, with its type and the skills that read it
  ([config-schema.yaml](plugin/skills/audit/config-schema.yaml)). The audit
  checks a repository's file against it, and tests keep it and the written
  reference listing the same fields.
- **Toolchain** — the runtime, compiler and checks used to build and test tools.
- **Bun** — the runtime that executes Jig's TypeScript commands and tests,
  installs their dependencies and bundles the tools.
- **TypeScript** — JavaScript with checked type declarations; Jig checks
  the types separately before running its commands.
- **mise** — a tool that installs the exact runtime version recorded by a repository.
- **POSIX** — the common standard behind macOS, Linux and other Unix-like
  systems: how processes are grouped and signalled, which commands exist
  (`ps`, `sh`), how file permissions work. Windows does not follow it, so
  code that relies on it needs a separate path there.
- **WSL (Windows Subsystem for Linux)** — a Linux system that runs inside
  Windows. Tools that need *POSIX* run there unchanged.
- **PATHEXT** — the Windows environment variable listing the file endings
  (`.exe`, `.cmd`, `.bat`, …) that count as runnable programs. Windows finds
  a command typed without an ending by trying each one in turn, so `claude`
  can name `claude.cmd`; a program that starts commands itself has to do the
  same search.
- **Job Object** — a Windows grouping of processes that the system can end
  together. A process a job member starts directly joins the job unless the
  job allows it to break away, and ending the job stops every process in it,
  which a *POSIX* process group does not guarantee. Work a member asks
  another service to start (through WMI's `Win32_Process.Create`, for one)
  is not in the job and survives it.
- **Task Scheduler** — the Windows service that starts programs on a
  schedule or on demand, as systemd and launchd do on Linux and macOS. A
  task names the program, its arguments and working directory, and the user
  it runs as; its **logon type** says how that user's credentials are found.
  The **interactive token** logon type runs the task in the user's own
  logged-on session, with everything that session can reach, and only while
  the user is logged on.
- **Hard link** — another filesystem name for the same file. Creating the name
  atomically lets a lock claim publish a complete owner record in one operation.
- **Subagent (plugin agent)** — a separately prompted helper with its own
  instructions and tool list that a skill or session hands one narrow job to.
  A plugin can ship subagents beside its skills; Claude Code loads them,
  Codex reads them only from its own agent folders.
- **Deterministic part and reasoned part** — the two kinds of part a
  system of agents is built from. A **deterministic part** is a script with
  no model in it: given the same records it does the same thing, and it
  refuses or reports what it cannot read rather than guess (a gate, the
  *dispatcher*'s *tick*, a tracker script, a release step). A **reasoned
  part** is a model session working from instructions and deciding (a
  skill's session, a pass of a *PR drive loop*, an implementer, the *Review
  Arbiter*, an audit's score where no *probe* decides). In Jig the reasoned
  parts decide and a deterministic part writes the shared record, checking
  what it is given. See
  [plugin/MECHANISMS.md](plugin/MECHANISMS.md).
- **Issue** — one unit of work in the issue tracker: what `/jig:do-item` picks
  up and a pull request closes. Skills say *item* for short. *Avoid*: ticket,
  card, task.
- **Issue key** — the short name a tracker gives an issue, which branch
  names, commit messages and pull requests carry to link work to it:
  `ENG-123` on Linear (the team's prefix and a number), `PROJ-123` on Jira
  (the project's key and a number), `#123` on GitHub Issues (a number
  within one repository). Each *tracker adapter* defines
  its key's shape, how a key appears in a branch name (`eng-123-…`,
  `123-…`) and in a file name (`ENG-123`, `issue-123`). Write a key quoted
  on a command line: an unquoted `#` starts a shell comment.
- **Tracker interface and adapter** — the small set of issue-tracker
  operations a skill is allowed to use (read an issue with its comments and
  children, move it to a workflow state, comment, the reads the delivery
  metrics need, and the open-issue reads a batch proposal ranks), and one
  implementation of that set for a particular tracker. The skills call the
  interface, so supporting a new tracker means writing an adapter, not
  editing the skills. Attaching a file is an
  operation of the interface each adapter holds in the form its tracker
  offers: an upload, the file in a comment, or a link to a hosted copy.
  [plugin/EXTENDING.md](plugin/EXTENDING.md#issue-tracker) lists what
  still assumes Linear. Adapters for Linear, GitHub
  Issues and Jira are built.
- <a id="governed-transport"></a>**Governed transport** — the one module through which Jig's code calls
  one outside system: a *forge*, an issue tracker, a reflection store. It
  reuses an answer it holds before it sends, asks the machine's *budget
  record*, bounds what one call can cost (a deadline, a page size on every
  list), adds the call to the *cost ledger* and fails as one of the
  *failure classes*. No other code sends to that system, and every
  transport is built from one shared library
  ([ADR-0021](docs/adr/ADR-0021-outbound-calls-are-governed.md)). The
  tracker adapters' transports and the forge's `gh` calls keep the budget
  and the deadline and fail as the failure classes; a tracker read
  is sent once more after a failure that may clear, a forge call is not;
  the transports record each attempt in the cost ledger. Shared caching
  and the boundary gates remain planned
  ([ROADMAP.md](ROADMAP.md) item 55).
- **Budget record** — what a machine knows of one credential's limits at an
  outside system: for each limit its size, what is left and how it refills,
  and until when the system refuses the credential. Every process on the
  machine shares the record, so the *dispatcher*'s *ticks*, the sessions it
  starts and a person's skills spend one allowance knowingly. A *governed
  transport* asks it before each request and tells it what each answer
  said; the dispatcher's own reads keep to a share of each limit
  (`outbound_share`,
  [configuration reference](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- **Cost ledger** — the record of what Jig's calls to outside systems
  cost: for each hour, system, credential, named operation and caller, the
  requests sent, the cost in the system's own unit (a tracker's complexity
  points, a forge's query points) and the time taken, with each known
  repository's part of it. It answers "what spent this quota" without
  probing the system. Hourly totals stay 7 days
  in the budget database; `jig budget` and each tick report read them, and
  a low-quota need names the operations projected to empty a quota, a
  calls-failing need names a caller outside the tick whose calls were all
  refused, and a probe-floor need names a change probe whose interval the
  machine file names under the floor the design's estimate of a run's cost
  puts under it.
  [Plugin README](plugin/README.md#the-dispatcher).
- **Failure class** — one of the closed set of ways a call to an outside
  system fails: rate limited (with the time it clears), unreachable, too
  costly, server fault, unauthorized, not found, invalid or local contention.
  Local contention means the local request budget was locked and the request
  never left the host. Each class has one policy for retries, what its reader
  shows meanwhile, and when a person is told. The *failure channel* is how
  the failure travels inside Jig.
- **Transport profile** — what a *governed transport* declares of its
  system's limits: which exist, how each refills, how an answer reports
  them, what a refusal looks like and who owns the quota. It holds no
  number the system reports; those are read from each answer. Planned
  ([ROADMAP.md](ROADMAP.md) item 55).
- **Quota owner** — whose allowance a call to an outside system spends,
  which is not always the credential that sends it: GitHub counts its
  limits per user across all of a user's personal tokens, and per
  installation across all of an installation's tokens. The machine's
  budget record is kept per quota owner, so several tokens of one user
  share one balance and one hold, while ledger rows and cached answers stay
  per credential.
- **Application token** — a tracker credential that belongs to an
  application registered with the tracker rather than to a person, which the
  application obtains itself (OAuth's client-credentials grant) and which
  has a rate limit of its own. The Linear adapter can send the reads it
  makes for its own bookkeeping on one, beside the personal key, and keeps
  everything that acts for a person on that key
  ([plugin/CONFIGURATION.md](plugin/CONFIGURATION.md#a-linear-application-beside-the-personal-key)).
- **Cost ceiling** — the most a query may cost in total, declared beside
  the query with its unit: objects (the sum over its paths of the nested
  page sizes' product) or, where the system's formula can be computed from
  the query text, the system's own cost unit. What one request can cost an
  outside system is then bounded when the query is written, and a gate can
  check it.
  Planned ([ROADMAP.md](ROADMAP.md) item 55).
- <a id="litellm"></a>**LiteLLM** — a [model gateway](https://www.litellm.ai/)
  that can route requests to providers and limit parallel requests per
  key. One agent session may send many requests.
- **Provider account** — an account of the *dispatcher* that pays for model
  use with the host's own key with a model provider, where a subscription
  account pays the program's vendor a flat fee. It names a harness, a
  provider, a base URL (optional for Anthropic on Claude Code and OpenAI on Codex), a *credential reference* and, for a key billed by
  the token, a *spend cap*. A launch on a provider account carries that
  credential and no other provider's key, routed through the *routing
  namespace*. The dispatcher admits it for a harness and provider pair it
  knows how to authenticate, and reports any other pair as configured and
  not admitted. Its *spend cap* is enforced and a provider's refusal parks
  the account by its class: until the reset for a rate limit, until the next
  day for credit that is spent
  ([plugin/CONFIGURATION.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#provider-accounts),
  [design/provider-accounts.md](design/provider-accounts.md)).
- **Compatible provider profile** — a machine-file declaration that adds a
  named provider route for an Anthropic Messages or OpenAI Responses
  endpoint. It binds that protocol to its harness credential variable and a
  list of allowed hosts; each account names an explicit base URL on one of
  them. This is a protocol and host pin, not a *harness profile* or a
  *transport profile*. A compatible-profile account is configured, not
  admitted until its harness request path can refuse cross-host redirects
  ([plugin/CONFIGURATION.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#compatible-provider-profiles)).
- **Credential reference** — the name of a secret in a store, such as
  `op://Vault/item/field`, written in configuration where the secret itself
  would otherwise go. A command the host configures turns the reference
  into the value at the moment it is needed, so the configuration never holds the value. A copy of a session's transcript masks the exact value wherever it is written, but a field that ends partway through the value can still hold a part of it; the harness's original transcript is removed once the launch ends. A *provider account*'s credential is one.
- **Routing namespace** — the environment variables that decide where an
  *agent harness* sends its model requests and how it authenticates: every
  name under a vendor's prefix (`ANTHROPIC_…`, `OPENAI_…`), the cloud
  switches and the vendors' login tokens. The *dispatcher* copies none of
  them from the host into a launch: a subscription account's launch carries
  none, and a *provider account*'s carries exactly what the dispatcher's
  routing table sets for its harness and provider, so a host's own settings
  cannot send a repository's code to a provider its *provider allow list*
  does not name. It covers the environment a launch starts with: a
  checkout's own harness settings can still set one inside a pass, with the
  same trust as the checkout's hooks
  ([design/provider-accounts.md](design/provider-accounts.md#the-routing-environment)).
- **XDG base directories** — the directories a program on Linux and
  other Unix systems keeps its files in, by kind: configuration, data, state
  and cache, each named by an environment variable (`XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`) and otherwise under
  the home directory (`~/.config`, `~/.local/share`, `~/.local/state`,
  `~/.cache`). A launch of OpenCode, which keeps its state there, names
  each beneath its *provider account*'s directory
  ([design/provider-accounts.md](design/provider-accounts.md#the-provider-pin)).
- **Provider pin** — what a launch of an *agent harness* that reaches many
  providers (OpenCode 2.x) carries beside its *provider account*'s
  credential: global policy rules materialized in the account's
  `$XDG_CONFIG_HOME/opencode/opencode.json` (which load ahead of a
  repository's `opencode.json` to allow the account's provider alone and
  deny plugins) together with inline `OPENCODE_CONFIG_CONTENT` settings
  that hold the provider to the account's base URL, so no other login,
  plugin or endpoint is used in the pass
  ([design/provider-accounts.md](design/provider-accounts.md#the-provider-pin)).
- <a id="agent-harness"></a>**Agent harness** — the program that runs an AI model as an agent: it
  reads the prompt, calls the tools, edits files and ends with a result.
  Claude Code and Codex are the harnesses Jig supports, and OpenCode an
  opt-in trial that runs only under a *provider account*. Jig
  reaches a harness through one interface, whose operations are what the
  *dispatcher* and the skills need of it: the command that starts a
  pass, the name a model has there, what a launch carries, what a run cost
  and how a stop is classified
  ([ADR-0026](docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)).
  The plugin's [*pass registry*](#pass-registry) lists Claude Code, Codex
  and OpenCode. The standalone harness runs the native Antigravity CLI
  through its own adapter. The *session runtime* says where a session runs.

<a id="pass-registry"></a>

- **Pass registry** — the plugin's registry of *agent harnesses*
  (`plugin/shared/agent-harness`), which lists the harnesses a pass can run
  on. Native Antigravity runs through the standalone harness and has a
  separate [*admission*](#antigravity-admission) path.

<a id="personal-seat"></a>

- **Personal seat** (named seat, eligible seat) — the named user's own
  Antigravity seat. The dispatcher's admission fixture requires a grant
  that covers the attempt's deadline.
  The **personal-seat billing route** assigns the run to that seat. API-key,
  gateway and shared-account routes stay distinct.

<a id="attempt-ledger"></a>

- **Attempt ledger** — an in-memory record of the *dispatcher's* attempts,
  used in fixtures and replay. Within one ledger instance it blocks
  duplicate launches and requires reconciliation when an earlier attempt's
  outcome is uncertain.

<a id="antigravity-admission"></a>

- **Antigravity admission** — the *dispatcher* fixture's decision about one
  workload attempt on a [*personal seat*](#personal-seat). The fixture
  checks the request and its seat grant, and returns a decision and diagnostics.
  gc's [*Admission*](#admission) is a claim on a worktree in the *launch guard
  record*.

<a id="standalone-harness"></a>

- **Standalone harness** — the `jig` program installed once on a machine,
  apart from the *plugin* and with its own releases, to carry out work orders
  for the *dispatcher*, to run a skill for a person on work no hub manages and
  to run the scripts of the skills that have moved out of the plugin.
  Such a run needs no *marketplace*, dispatcher or hub. The plugin's launcher starts
  it only after checking it against the *installation record*. No release is
  published yet. Not the *agent harness*, which runs the model
  ([how it is found and checked](plugin/README.md#the-standalone-harness)).

<a id="release-manifest"></a>

- **Release manifest** — the signed file that says what one tested release
  consists of: the *digest* of the *standalone harness* for each platform, the
  operations it offers, and the one *plugin* version each agent tool was tested
  with. The signature proves who released it and that nothing in it changed
  since. Unrelated to a *workspace manifest* or a plugin's own manifest
  ([its form](plugin/RECORDS.md#the-standalone-harness-installation)).

<a id="installation-record"></a>

- **Installation record** — the file the *standalone harness*'s installer
  leaves in the user's own folder after checking a *release manifest*'s
  signature. It says where the harness, the manifest, the agent tools and Git
  are, and which *digests* the harness and the manifest must have. A start
  that does not match it is refused
  ([its form](plugin/RECORDS.md#the-standalone-harness-installation)).

- **Installed set** — what one *installation record* pins together: the
  *standalone harness*'s program, its *release manifest*, and each agent tool's
  program and plugin copy. A *signed successor* is a release signed with the
  same key and a higher sequence number; `jig upgrade` installs nothing else
  over an installed set.
- **Harness machine files** — the files outside the *installed set* that name
  its program and that every install and upgrade refreshes: the collection
  job, the `jig` command with its launcher copy, and the Codex turn-budget
  hook. Not the [machine file](plugin/CONFIGURATION.md#the-machines-dispatch-file),
  a person's own configuration.

<a id="attempt-record"></a>

- **Attempt record** — the file the *standalone harness* keeps while one
  attempt of a managed work order is under way: which harness runs it, the
  mark its processes carry and its temporary directory. A record whose harness
  is gone names an attempt that was cut off, so what it left can be ended
  ([how](packages/README.md#when-the-harness-is-killed)).

<a id="attempt-guard"></a>

- **Guard (of an attempt)** — a second process of the *standalone harness*
  that waits beside one attempt and ends the agent and what it started when
  the harness itself is killed
  ([how](packages/README.md#when-the-harness-is-killed)).

<a id="spki-der"></a>

- **SPKI DER (SubjectPublicKeyInfo in the Distinguished Encoding Rules)** —
  the standard binary form of a public key: its algorithm, then the key. The
  *installation record* keeps the release key in it, written as base64. A PEM
  file (`-----BEGIN PUBLIC KEY-----`) holds the same bytes between its first
  and last lines.
- **Spend cap** — the amount of money per day against which the
  *dispatcher* admits a *provider account*'s launches, with an optional
  ceiling for one run. A launch the day's remaining amount does not cover
  is refused before it starts, and the cost the harness reports goes into
  the *cost ledger*. It bounds what is admitted, and a pass that finishes
  over its reservation is not stopped
  ([plugin/CONFIGURATION.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal),
  [design/provider-accounts.md](design/provider-accounts.md)).
- **Usage window** — a span of time over which a flat-rate plan's vendor
  bounds its use, refilled whole when the window resets: an OpenCode Go plan
  has a rolling window of five hours, a weekly and a monthly one, each a share
  of the month's allowance. Before a launch on an OpenCode Go *provider
  account*, the *dispatcher* reads how much of each is used, and parks the
  account until the reset of any that is spent
  ([design/provider-accounts.md](design/provider-accounts.md#usage-windows)).
- <a id="outside-consumer"></a>**Outside consumer** — anything outside the
  *dispatcher* that spends a subscription login one of its accounts uses, so
  that it spends the account's *usage windows* without holding a *slot*: a
  service such as an automated pull-request reviewer, a manual session, a host
  without enrollment or an old client. A host names the services among them
  in `accounts[].outside_consumers`. On `main`, the machine-file reader
  validates those names only; in `v0.442.5`, the standalone dispatcher treated
  an account declaring them as shared, held it closed when a readable usage
  source could not be read, kept any configured
  [shared-account reserve](#shared-account-reserve), and accepted
  quota-failure reports for it. Not a *consumer repository*, which is a
  repository that uses Jig.
- <a id="shared-account-reserve"></a>**Shared-account reserve** — the share
  of each *usage window* a subscription account keeps free for work outside
  the dispatcher, such as an *outside consumer*, declared per window as
  `accounts[].reserve`. On `main`, the machine-file reader validates that
  mapping only; the hosted-Hub dispatcher enforces its separate per-runner
  `reserve` (`short` and `weekly` windows in `host.json`) without raising a
  `shared-account-quota` need. In `v0.442.5`, the standalone dispatcher
  admitted no new launch on an account once a reserved window reached
  `100% - reserve`, left passes already running to finish, resumed once the
  window reset, and raised an urgent `shared-account-quota` need per account
  and window
  ([plugin/CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file),
  [design/hub-slot-pools.md](design/hub-slot-pools.md)).
- **Harness profile** — the configuration a stage's *agent harness* runs
  with, kept apart from the host's own configuration of that harness: its
  instructions, system-prompt text, skills and the extensions it may load.
  A repository may add instructions, prompt text and skills to a profile,
  and an extension that runs code loads only from the host's allowlist.
  Planned ([design/provider-accounts.md](design/provider-accounts.md)).
- **Provider allow list** — the model providers a repository's code may be
  sent to (`dispatch.allowed_providers`), named in the repository's own
  *dispatch* configuration and read from its default branch. The
  *dispatcher* starts no pass for the repository on an account of another
  provider; a subscription account counts under its vendor's provider. A
  repository with no list uses only its Claude and OpenAI subscription
  accounts under the local dispatcher; a hosted Hub then restricts no
  provider.
- **BYOK (bring your own key)** — paying a model provider with a key the
  team or the host already holds, in place of a subscription the agent
  program's vendor sells. In Jig that is a *provider account*.
- **ADF (Atlassian Document Format)** — the JSON form Jira stores rich
  text in (issue descriptions, comments). Jig's Jira adapter converts it to
  Markdown when it reads and from Markdown when it writes, so the skills
  only ever handle Markdown.
- **JQL (Jira Query Language)** — the query language Jira searches issues
  with (`project = ENG AND labels in ("a")`). Jig's Jira adapter builds
  every listing as one JQL query; a label read from a field
  (`issue_tracker.jira.field_labels`) becomes a clause on that field.
- **Batch** — several small, independent issues from one area of the code
  closed by one pull request, with one commit for each issue, so the review
  is paid once instead of once per issue
  ([work-batch](plugin/skills/work-batch/README.md)).
- <a id="batch-anchor"></a>**Batch anchor** — what a batch is drawn from: an area of the
  *change-area catalog*, a path in the repository, an epic, or one issue
  whose area's other open issues join it.
- **In-flight compatibility bucket** — one of four classes a *dispatcher*
  gives a candidate pickup by weighing its *footprint* against the work
  already in flight: `clean` (touches nothing in flight), `overlapping`
  (shares some path with it), `over-bound` (a file it reaches already has
  `max_per_file` pieces of work in flight), or `unknown` (its footprint, or
  a partly unknown in-flight footprint, cannot be read). Work-batch grouping
  joins only candidates in one bucket, so an overlapping or unknown item
  never drags a clean sibling down an overlap tier or into a serialized hold
  ([design/overlap-aware-admission.md](design/overlap-aware-admission.md)).
- **Sibling affinity** — how the *dispatcher* prefers one candidate over
  another when it has to choose which items join a work *batch* after the
  lead: a shared file first, then a shared directory, then the lead's epic,
  with the ranking's own order breaking ties
  ([design/overlap-aware-admission.md](design/overlap-aware-admission.md)).
- **Solo-only issue** — an issue that never joins a *batch* because it
  carries a *sensitivity flag*, the human-in-the-loop label or the
  manual-operations label: each starts a review gate or a human step that
  would apply to every other change in the pull request.
- **Launcher** — the program an issue tracker's "open in coding agent" button
  runs. Jig's assigns the issue to whoever opened it, saves the whole
  issue to a file the agent reads, chooses the repository from the issue's
  label and opens a workspace for the agent through a *workspace provider*.
  It left with the `hub-1.0` cutover and lives on `main`. Not the
  plugin's launcher, which starts only the *standalone harness*.
- **Workspace runtime** — the app or terminal tool that creates an agent's
  workspace, usually a git *worktree*, and runs the agent session in it.
  Jig's practices name none; its tooling targets Herdr first and also
  supports others, Orca and Conductor among them
  ([ADR-0005](docs/adr/ADR-0005-herdr-is-the-primary-workspace-runtime.md)).
- **SSH (Secure Shell)** — the standard way to log in to another machine
  and run commands there over an encrypted connection; a *workspace runtime*
  can use it to run an agent's workspace on a remote host.
- <a id="workspace-provider"></a>**Workspace provider** — the part of the *launcher* that opens the agent's
  workspace in one *workspace runtime*. Providers differ only in that last
  step, so adding one does not change the rest of the launcher; which exist
  and which are planned is in the launcher's README on `main`.
- **Dispatcher** — in the retired standalone release line (up to `v0.442.6`),
  the standalone program that started the stages of the execution line with
  nobody at the keyboard: a pickup for an item assigned to the *factory
  identity*, a restart of a stopped review drive, and the follow-up after a
  merge. It ran as a *tick* on a timer, started sessions through a *session
  runtime*, and never answered a parked question. It was Jig's first *control
  plane*. On `main`, the
  [dispatcher](packages/hub/README.md#run-work-on-a-host) is the program on
  each *machine* that claims offers from the *hub*, runs them and publishes
  their results. It stays a separate process, designed to run under its own
  system user because it holds the machine's accounts and credentials; running
  the hub and dispatcher as user units of one account shares that account's
  access to those credentials (see [the hub guide](packages/hub/README.md)).
  Texts for users say *machine* instead
  ([ADR-0037](docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)).
- **Tick** — one run of the standalone *dispatcher* in the retired standalone
  release line (up to `v0.442.6`): read the tracker, the pull
  requests' drive ledgers and the running sessions, work out which stages
  are wanted and not running, report them, and start them only when told
  to. What is wanted comes from those records alone; the dispatcher keeps
  only what it did: what it started and how each ended, a receipt per
  tick, and the account walls and repeat suppressions those imply, so
  stopping it loses nothing and the next tick finds the same facts.
- **Launch record** — the *dispatcher*'s record of one session it started,
  written before the launch: what it starts, on which pull request or item,
  on which subscription account, and a random token. The wrapper that runs
  the session adds the *process identity* it runs as and, when it ends, the
  stage's exit. A launch whose answer is lost still has its record, so it holds its
  stage and its account's *slot*, and is never followed by a second launch.
- **Launch result** — how a pickup's or a follow-up's pass says it ended,
  recorded on its *launch record* and read by every reader as one of these
  words: `done`; `waits`, a pass that will start again once a time has
  come (a rate limit's reset, or a *follow-up arm* still pending);
  `parked`, a pass that stopped on a *framed decision* it wrote for a
  person; and `failed`, any other end, or none recorded. `waits` and
  `parked` are kept as `failed` beside the wait's time or the decision, so
  a release that knows neither holds such a pass for a person rather than
  starting it again; a pending *follow-up arm* and a parked decision do
  not count as a failure on this release, and a rate-limit wait is logged
  as a quota wall.
- **Red base** — a repository pause the *dispatcher* infers when pickups of
  distinct items report the same failing check at the same starting base
  commit. While it holds, ordinary pickups and relaunches wait; expedited
  pickups, pull-request drives and follow-ups keep their normal admission.
  The pause clears when the integration branch's head is observed to have
  advanced, or a maintainer acknowledges the commit
  (`dispatch.red_base_resume_at`).
- **Stuck launch record** — a *launch record* still pending that no tick
  launches again: every launch it is allowed (two) ended as not started or
  unanswered with at least one unanswered, a follow-up's replay can never be
  proven safe, it names no workspace, or the runtime answered its launch as
  started longer ago than `unclaimed_after` and no wrapper claimed it. Unlike a retryable pending record, which a tick
  launches again once its guards allow (a hold, a failed read, a missing
  command or an account's *wall* can delay that), and an unknown one, whose
  session may still be running, it waits for a person to clear it. The
  *dispatcher* notifies it as needing a person.
- **Slot** — one session the *dispatcher* may hold on a subscription
  account at once. Each account has a cap of slots (two by default); a
  *launch record* that is pending, running or unknown holds one.
- <a id="stage-cap"></a>**Stage cap** — in `v0.442.5`, the
  [`accounts[].stage_caps` limit](plugin/CONFIGURATION.md#the-machines-dispatch-file)
  on the slots one stage can hold on an account, alongside
  `max_per_account`. A cap of zero holds out that stage. The standalone
  dispatcher counted launch records by stage. It counted a takeover or a
  live driver with no record under `rearm`. A takeover and the record it
  replaced on the same account counted once under the original stage.
- <a id="slot-pool"></a>**Slot pool** — a proposed limit on how many
  sessions participating hosts can run together on one account. The
  *hub* knows the pool by a name independent of the account's credentials.
  See [sharing slots across hosts](design/hub-slot-pools.md).
- <a id="slot-lease"></a>**Slot lease** — a proposed renewable reservation
  in a *slot pool* for one dispatch session or worker brief. When the
  lease expires the host loses permission to start. A session that may
  still be running keeps its place until its exit is established.
- **Wall** — a subscription account's usage limit, as the *dispatcher*
  records it once a session it started stops on it: the account is left
  out of every launch until the wall's reset. A later write never moves the
  reset earlier.
- **Session runtime** — the interface the *dispatcher* starts agent
  sessions through: list the sessions in a repository's workspaces, open a
  workspace, launch a session on a subscription account, notify a person.
  Orca is its first implementation
  ([ADR-0011](docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md)); a
  *workspace runtime* becomes another by implementing the same methods. The
  *process runtime* implements them with no workspace app at all.
- **Program status** — the state a program reports to its own terminal
  through [OSC (Operating System Command) 7501](https://www.superlogical.com/rex/docs/build/program-status):
  `idle`, `working`, `blocked`, `done` or `error`. A blocked report can say
  whether it needs permission, an answer or authentication. A *workspace
  runtime* may expose those reports to Jig's *session runtime*. The agent
  reports its own status; Jig's commands do not emit it, since drives and
  dispatch ticks run detached and rarely hold a terminal.
- **Headless pass** — a non-interactive agent run: it receives a task,
  works without a person replying in a chat session, and exits with a result.
  The *dispatcher* can start a follow-up this way on its chosen account
  even when the *session runtime* cannot bind a new interactive session to
  that account.
- **Closing report** — the short record of what a run the *dispatcher*
  started concluded: its question for a person if it has one, the next step
  it suggests, and a cause when it fell short: a `closing-report/v1`
  record that holds conclusions, never output. A pickup's, a follow-up's or
  the *steward*'s *headless pass* writes it as its last act through
  `main`'s release `jig dispatch report`, which keeps it on the launch record and its fields
  on the run's row of the outcome log; for a drive, whose last pass cannot
  know it is last, the driver writes it when the drive stops, from its own
  stop and the last *round report*, and the dispatcher's wrapper records
  it. The wrapper prints the report as the run's last lines. The *steward*
  reads a run's transcript only when the run left no report. Designed in
  [design/dispatched-sessions.md](design/dispatched-sessions.md#the-closing-report).
- **Round report** — what one pass of a drive concluded about its round, in
  the fields of a *closing report*, written by the pass as its last act
  (`round-report.ts`) to the drive's state directory, stamped with the
  pass's launch and round, and never into the handoff narrative. When the
  drive stops, the driver's own closing report ends with the `concluded`
  of the last round report of its launch. Designed in
  [design/dispatched-sessions.md](design/dispatched-sessions.md#the-closing-report).
- **Transcript copy** — the end of a dispatched run's transcript, the
  agent vendor's own record of the session, that Jig copies to the host's
  state directory, with credentials redacted, when the run ended without a
  *closing report* and its wrapper could not say why. The *steward* reads an
  excerpt of it to record the run's cause, and a person can read the rest;
  it is removed seven days after that cause is recorded, and at the latest
  after the host's receipts retention. Jig keeps none for a run that
  reported, and never deletes the vendor's own files
  ([plugin/README.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/README.md#the-closing-report)).
- **Process runtime** — a *session runtime* that runs a *headless pass* as
  a plain managed process in a git worktree Jig opens itself, with no
  terminal and no desktop app, through the host's service manager. It runs
  by default on Linux and macOS; on x64 Windows a host chooses it with
  `runtime: process`. A host
  chooses Orca with `runtime: orca` in its *machine dispatch file*
  ([configuration](plugin/CONFIGURATION.md#the-machines-dispatch-file)). Its design is in
  [design/dispatched-sessions.md](design/dispatched-sessions.md#the-process-runtime).
- **Machine dispatch file** — the one file on a host that says what its
  *dispatcher* starts: which repositories and stages, on which accounts,
  through which *session runtime*. Only the host sets it; a repository
  cannot (`~/.jig/dispatch.yaml` by default,
  [plugin/CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).

<a id="attach-and-take-over"></a>

- **Attach and take-over (of a dispatched run)** — what a person does to a
  run the *dispatcher* started on the *process runtime*, from any shell on
  the host with `main`'s release `jig dispatch attach <record> [--take-over]`. **Attaching**
  follows the run: it prints the run's worktree, account and stage, then
  its output until it ends, and leaving it leaves the run going. A
  **take-over** hands the run to the person: it first holds the run's pull
  request or item in the person's name so no tick starts anything on it,
  then stops the run, records its end `by: person` (which frees the
  account's slot), and prints the command that resumes the agent session in
  the worktree, without running it. It differs from a drive's *takeover*
  (*re-arm and takeover*), where a new driver replaces a stuck one and the
  work goes on unattended; here a person takes the work out of the line
  ([plugin/README.md](plugin/README.md#the-dispatcher)).
- **Factory identity** — the tracker user a repository assigns an item to
  when the *dispatcher* should pick it up. An item assigned to it and in
  one of the repository's dispatch states is started, when a person with
  write access made the assignment. The `do-item` session claims it
  (assigns it to itself and moves it to the in-progress state, refusing an
  item someone already holds), which keeps an item from being picked up twice
  in all but a race between two claims, which the dispatcher reports.
- **Stalled pickup** — on `main`'s retired standalone dispatcher (`v0.442.5`),
  an item the *factory identity* or a pickup for a *served person* claimed
  (in its in-progress state) that had no running session for longer than the
  repository's `dispatch.stalled_after`. The identity's item counted when a
  launch of that host or a claim marker took it, or always under
  `dispatch.stalled_scope: assigned`. The standalone *dispatcher* never
  started it afresh; when the tree its pickup ran in still held the work it
  left (commits not pushed, edits not committed, or no result recorded), it
  relaunched that pickup once per head in that same tree to push and record
  it (`dispatch.stalled_relaunch`), and otherwise reported the stall for a
  person to settle (or moved the item to `pr_open` once an open pull request
  from the launch branch linked it). On `hub-1.0`, the hosted hub recovers
  stalled attempts through lease expiry in Hub eligibility and does not read
  `dispatch.stalled_relaunch` or reuse local trees.
- **Double claim** — an item more than one running session works on at
  once: two workspaces, or a workspace beside a launch the *dispatcher*
  still holds for another one. The dispatcher reports it and starts
  nothing for it.
- **Follow-up marker** — a hidden-marker comment on a merged pull request
  that claims its follow-up (a *forge claim*), so one run settles the merge: the
  *dispatcher* posts one before it starts the follow-up's session, and a
  follow-up a person runs by hand posts one too and marks it done when it
  succeeds. Of two, the earlier comment wins, and the later run stands
  down. Only a marker from the dispatcher's own account or from an owner,
  member or collaborator of the repository counts.
- <a id="address-of-a-station"></a>**Address (of a station)** — the name of one *station* on one piece of
  work, written `station@repository#key`: `drive@jig#456` is the drive of
  pull request 456. Nobody declares one. It is resolved from the records
  the line keeps (the tracker claim, the *drive ledger*, the *launch
  record*), so it stays the same across every session that holds the
  station and still answers when none does.
- **Carried item** — a claimed item no session holds that an open pull
  request of its own repository carries: the line links the pull request to
  the item, and the pull request has a drive, whatever its state (live,
  converged and waiting for a person's merge, parked on a person's
  question, stopped for a re-arm or a re-drive, or undecided for one tick).
  The dispatcher reports it, and the line lists it, as carried, with the
  drive's state, rather than as a stalled pickup: a person's step there is
  the pull request's own need. A pull request with no drive does not carry
  it, and the stall need names the pull request. An item a pull request
  merged within the last day links is not a stalled pickup either: its
  follow-up settles it.
  An item already in the tracker's pull-request-open state, or with a move
  to it still to make, keeps its existing handling and is not reported as
  carried.
- **Dispatch dashboard** — in the retired standalone release line (up to
  `v0.442.6`), the page a person watched and steered the standalone execution
  line from, and the process that served it (`jig dispatch dashboard`). Its
  source and command remain only in that release line; on `main`, Jig's
  dashboard (*Relay* in the code) replaces it. The retired page showed one
  *machine*'s *dispatcher*: what was safe to merge, what waited on the person,
  what ran,
  what was queued, and (in its Capacity view) account quota and roles. Each
  machine served its own read-only loopback dashboard, and its page's Send
  posted a parked decision's answer from the person's browser with a token
  kept there; a laptop could serve the page to any browser, Orca's among
  them, and show hosts through a *source feed*. It kept no copy of the line,
  and nothing the line did waited on it
  ([ADR-0013](docs/adr/ADR-0013-records-not-a-daemon.md)). Not the *shared
  control plane*. See
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md).
- **Piece of work** — what the *dispatch dashboard* shows as one card and one thread: a
  tracker item, the pull request it opens and that pull request's
  follow-up, joined by their aliases (the item key, the branch name, the
  pull request), each join with the evidence for it. A pull request with no
  item is one, and so is an item with no pull request yet. Each of its
  stations has an *address*. See
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md#a-piece-of-work-and-its-views).
- **Work identity** — how the *dispatch dashboard* draws a pull request or
  an issue wherever it names one: an icon, the number or key as its link, a
  Copy, and a popover with its title, kind, standing, repository, *linked
  work* and one link out. A pull request's icon shows only its standing on
  the forge; an issue's is the same whichever product holds it. See
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md#a-piece-of-work-and-its-views).
- **Linked work** — the pull requests and issues a card's own is joined to:
  for a pull request, the issues it closes or was opened from; for an issue,
  the open pull requests that close it. A card shows up to two after its
  *work identity*, then "+N more", and says when none was found or when the
  read could not tell.
- **Card with gutter** — the *dispatch dashboard*'s one way to open and
  close a card: a chevron in a fixed column at the card's left, so it sits
  in one place on every card of a view, and a tap anywhere on the card that
  is not a link, a button or a field.
- **QR code** (quick response code) — a square barcode a phone camera can
  scan to open an address; scanning transfers the address and does not
  authenticate the reader.
- <a id="secure-context"></a>**Secure context** — a page environment the browser considers trustworthy,
  normally because it was delivered over an encrypted web connection or
  from the browser's own loopback address. Browser APIs such as the
  clipboard require it, and may also require permission. An unencrypted web connection to another
  machine's private address does not qualify just because the network is
  encrypted. A phone reads
  the *dispatch dashboard* through its encrypted private-network front for this reason. See
  [MDN's secure-context definition](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts).
- <a id="private-network-front"></a>**Private-network front** — a layer that publishes a
  machine's *dispatch dashboard* from its loopback address to a private network, with a
  certificate, so a phone can open the page; called a front for short.
  Tailscale Serve is its first implementation: it can name the viewer in a
  request header, but the dashboard does not use that identity for
  per-repository access control. A reverse proxy with an identity provider,
  or an *SSH* tunnel, does the same job. A front never publishes
  to the open internet. The dashboard reads the viewer's identity only for
  its *act route*, where the host's owner turns that on; otherwise a front
  does not let the dashboard write. See
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md#a-front-on-a-private-network).
- <a id="act-route"></a>**Act route** — the *dispatch dashboard*'s guarded way to take a
  person's command through its *private-network front*: off unless the
  machine file sets `dashboard.acts`, only on the dashboard's private
  socket, only for a listed tailnet login on a device the tailnet's grant
  names. This release carries no command for it to run, so it refuses every
  act with that reason, and every refusal is a line in its act log
  ([ADR-0019](docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md#the-act-route)).
- **WebAuthn** — the browser standard for asking a credential on a device or
  security key to authenticate a person. Local verification can require the
  device's unlock; it does not prove to Jig that a forge comment came from
  a person rather than a pass. See [the phone unlock design](design/priorities-and-overview.md#phone-unlock-and-browser-evidence).
- **PRF extension** — WebAuthn's pseudo-random function extension: a supported
  credential returns secret bytes bound to that credential and the supplied
  input. The proposed browser unlock derives a wrapping key from those bytes
  to protect a stored token. Support must be checked with the actual credential.
  See [the phone unlock design](design/priorities-and-overview.md#phone-unlock-and-browser-evidence).
- **HKDF** — HMAC-based key derivation function, a standard way to derive a
  cryptographic key from secret input with a separate purpose and salt.
  The proposed browser unlock derives a wrapping key from a credential's
  PRF output. See [the unlock design](design/priorities-and-overview.md#phone-unlock-and-browser-evidence).
- **AES-GCM** — Advanced Encryption Standard in Galois/Counter Mode, an
  encryption scheme that also detects changed ciphertext. Each encryption
  under a key needs a fresh nonce, a value used only once.
  See [the unlock design](design/priorities-and-overview.md#phone-unlock-and-browser-evidence).
- <a id="hub"></a>**Hub** — the server a team runs so that Jig runs the work
  by itself, on one *machine* or many: Jig's *shared control plane*. It
  reconciles source facts, schedules managed work and records authority for
  launches and writes. Jig comes in two steps: in your session, where a
  person starts the skills without a hub for work outside *managed mode*, and
  with a hub. Where the hub runs (a person's machine or a team's server) and
  how it hears of changes for each source (*webhooks* at once, or looking on
  a schedule) are two settings of the second step, not levels; a private hub
  can take webhooks
  ([ADR-0016 § v1.17](docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)).
  Texts for users write "the hub" in lower case, only in texts for whoever
  installs, operates or evaluates deploying Jig; a person using the dashboard
  reads "Jig" ([ADR-0037](docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)).
  The hub on `main` that schedules managed work has no public release;
  `v0.442.6` ships only the earlier optional hub (`jig hub serve`), which
  does not schedule work.
  See [Hub architecture and access](docs/architecture/hub.md).
- <a id="machine"></a>**Machine** — a computer where agents work, whether a
  person starts them in a session or a *hub* offers them the work. Code, designs and maintainers' documents
  call it a host, and the program on it the *dispatcher*; a runner is one of
  the agent configurations it runs. Texts for users say machine
  ([ADR-0037](docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)).
  *Avoid* in texts for users: host, dispatcher, runner.
- <a id="hub-instance"></a>**Hub instance** — one independently trusted
  *hub* with a stable identity, its own keys, permissions and data.
  A **deployment** is the infrastructure running it. Moving a hub to
  another machine can preserve the instance. See the [proposed
  boundary](design/hub-data.md#instance-boundaries).
- <a id="managed-mode"></a>**Managed mode** — the Hub's way to automate
  dispatch, the second of Jig's two steps. One *hub* schedules the work. The host decides whether
  it can run each task. The host needs current authority to admit a new
  launch or write. See [the hosted hub](design/hosted-hub.md).
- <a id="attached-dispatcher"></a>**Attached dispatcher** — a dispatcher
  installed alongside the [hub](design/hosted-hub.md) on one machine. It runs under a separate account and follows the same
  rules as a remote execution host; on a single machine, running the hub
  directly without a container requires the proven isolation boundary of
  [ADR-0038](docs/adr/ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md).
- <a id="integration-runtime"></a>**Integration runtime** — a separately
  installed connector for a [hub](design/hosted-hub.md#what-each-installation-includes)
  that polls an assigned source scope on a schedule; a private hub can take
  *webhooks* too, and a deployment can choose webhooks or polling per source.
  It reads changes from approved sources and reports observations to the
  hub. It has no authority to run tasks or change those sources.
- <a id="authority-generation"></a>**Authority generation** — the increasing
  number that identifies which coordinator may schedule a repository's
  work in the [hosted hub proposal](design/hosted-hub.md). A handover or
  restore must exclude attempts from earlier generations.
- <a id="source-binding"></a>**Source binding** — the record of who may
  publish to a repository or tracker namespace: people working locally with
  no hub, or one *hub instance* at an *authority generation*. The hub keeps it
  in its own store, or, for an owner who wants more protection, reads it from a
  [binding registry](#binding-registry). Publication entry points must verify it
  before publishing when they integrate the registry. See [who may publish](design/hosted-hub.md#who-may-publish).
- <a id="binding-registry"></a>**Binding registry** — a protected Git
  repository of a source's owner that says which hub works each source. Its
  history can only grow, and it is outside every checkout and every hub, so a
  second hub or an old backup reads there that a source is not its own. It is
  optional. See [tighten security later](packages/hub/README.md#tighten-security-later).
- <a id="hub-sign"></a>**Hub sign** (planned) — the label `jig:managed` on each
  repository and tracker project that a *hub* works in, so that everybody who can
  read the place sees it. `jig` looks for it before a person's own session writes
  there, and refuses when it finds it. It can stop a write and never allow one
  ([design](design/work-without-a-hub.md#how-a-hub-shows-itself)).
- <a id="service-account"></a>**Service account** — an account in a
  tracker's or forge's organization that belongs to no person, so it keeps
  working when people leave. On Jira Cloud it is the second way to sign the
  hub in, beside a [3LO app](#3lo-app): the hub holds its read credential,
  and only the dispatcher holds its read-and-write credential. See
  [Jira as a source](design/hub-jira.md#signing-in).
- <a id="3lo-app"></a>**3LO app** — an app registered with Atlassian that acts
  for an account which agreed to it once in a browser ("three-legged OAuth",
  the OAuth 2.0 authorization code flow). The app gets an access token that
  ends soon and a refresh token that is replaced at every use. The hub signs
  in to Jira Cloud this way with an account made for it. See
  [Jira as a source](design/hub-jira.md#signing-in).
- <a id="checkpoint"></a>**Checkpoint** — a signed snapshot in a protected
  [source-binding](#source-binding) registry. Its root file `checkpoint.json`
  holds the snapshot or lists its parts. The snapshot records every subject
  and the namespace declaration at `atCommit` in canonical JSON and names
  the preceding checkpoint by its digest when one exists. A verified
  checkpoint bounds the history a reader must walk to the commits after it. See the [registry guide](packages/hub/src/core/source-bindings/README.md#checkpoints-authority-and-continuity-proof).
- <a id="checkpoint-authority"></a>**Checkpoint authority** — the registry
  owner's trusted [Ed25519](#ed25519) keys for signing a [checkpoint](#checkpoint).
  The reader gets the public keys through its trusted `checkpointKeys`
  configuration and checks the signer against that list. See the
  [registry guide](packages/hub/src/core/source-bindings/README.md#checkpoints-authority-and-continuity-proof).
- <a id="continuity-proof"></a>**Continuity proof** — the checks that let a
  reader start at a [checkpoint](#checkpoint) and reach the same binding
  as a reader walking history from the registry root. The signer checks
  the history before signing. The reader verifies the signature, the
  checkpoint's placement and ancestry, its link to the previous checkpoint,
  the tree it records, and the append-only history after it. A reader
  with a remembered head also checks that the head is still in that
  history. See the [registry guide](packages/hub/src/core/source-bindings/README.md#checkpoints-authority-and-continuity-proof).
- <a id="rollout-generation"></a>**Rollout generation** — the increasing
  number the [hosted hub](design/hub-rolling-upgrades.md) keeps per fleet
  for one rolling upgrade batch. A switch or competing operator must
  match its expected generation and step, so a stale or duplicate
  authorization cannot advance it.
- <a id="revocation-freshness"></a>**Revocation freshness** — the age of
  the last verified revocation check against its operator-configured bound
  in the [rolling upgrade proposal](design/hub-rolling-upgrades.md). When
  it runs out, managed authorization expires until a fresh check succeeds.
- <a id="relay"></a>**Relay** — the name the code and the designs give
  Jig's dashboard and installed app. It shows work, decisions, merge
  evidence and fleet health within the viewer's grant. Users read "Jig":
  Relay was a design's name. Stored values that carry it, such as the
  browser's `jig-relay-…` keys and `/relay.html`, keep it
  ([ADR-0037](docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)).
  *Avoid* in texts for users: Relay, Jig Relay.
- <a id="effect-admission"></a>**Effect admission** — the Hub's durable
  decision to permit a specific launch or write. See [admission and
  handoff](docs/architecture/hub.md#admission-for-each-launch-or-write).
- <a id="work-order"></a>**Work order** — the bounded inputs a host gives a
  worker for one task in [managed mode](design/hosted-hub.md). The work
  identifier stays the same across retries. An **attempt** identifies one
  grant to run it and report a result.
- <a id="review-page"></a>**Review page** — one contiguous slice of the
  frozen review inventory a *hub* serves, handled by one worker launch in
  [managed mode](design/hosted-hub.md). Its **page assignment** names the
  slice the launch works on; its **page result** is the host's record that
  the launch finished that slice. **Review page admission** is the hub's
  check that each launch takes the next page after one that finished.
  See [the admission rules](design/hub-protocol/ordering-and-recovery.md#review-page-admission).
- <a id="workload-identity"></a>**Workload identity** — a verifiable name
  for software acting on a network. Several running copies of a service
  can share a name. The [identity study](design/hub-workload-identity-research.md)
  considers **SPIFFE** (Secure Production Identity Framework for Everyone),
  a standard for issuing and verifying short-lived credentials for these names.
  **SPIRE** (SPIFFE Runtime Environment) is one implementation that checks
  machines and processes before issuing credentials.
- <a id="usable-slots"></a>**Usable slots** — how many agents a host can
  run at once under its current local limits, including agents already
  running. See [host scheduling](design/hub-hosts-as-capacity.md#scheduling).
- <a id="execution-place"></a>**Execution place** — what an enrolled host
  starts one agent in, such as an isolated process. Future candidates include a container,
  a virtual machine and a task on a cluster. The host holds the lease and
  the right to publish. Access for the run follows the host's policy. See [hosts as capacity](design/hub-hosts-as-capacity.md#where-work-runs).
- <a id="agent-executor"></a>**Agent Executor (AX)** — a system that prepares
  workspaces and runs isolated tasks on a cluster. The [identity study](design/hub-workload-identity-research.md)
  considers it for future use.
- <a id="webassembly"></a>**WebAssembly (Wasm)** — a portable instruction
  format. A runtime executes a module and supplies the functions it may
  call. The WebAssembly System Interface (WASI) defines common functions
  for access to resources such as files.
- <a id="idempotency-key"></a>**Idempotency key** — a stable identifier for
  one intended request or effect. A receiver can recognize a retry and
  return the recorded result without repeating the action.
- <a id="viewer-feed"></a>**Viewer feed** — the [hosted dashboard's](design/hosted-hub.md)
  proposed stream of changed rows and removals a viewer may see. Each
  batch updates the affected views together.
- <a id="lower-camel-case"></a>**Lower camel case** — join words, starting
  with a lowercase letter and capitalizing each later word, as in
  `expectedRevision`. In **kebab case**, join lowercase words with
  hyphens, as in `expected-revision`.
- <a id="typebox"></a>**TypeBox** — a library for describing the shape of
  data once and deriving both [JSON Schema](https://json-schema.org/draft/2020-12)
  rules for checking values and TypeScript types for callers.
  See the [proposed protocol workspace](design/hub-interfaces.md#one-definition-for-each-message).
- <a id="elysia-and-eden-treaty"></a>**Elysia and Eden Treaty** — a web
  framework and a client that derives TypeScript types from the server's
  routes. The [proposed hub interfaces](design/hub-interfaces.md) use them
  at the web boundary.
- <a id="react"></a>**React** — a library for building browser interfaces
  from components that update as their data changes.
- <a id="tanstack"></a>**TanStack** — a family of libraries for browser
  applications. Router connects addresses to views, Query manages cached
  server data, Table organizes rows and columns, and Virtual renders the
  visible portion of a large list.
- <a id="base-ui"></a>**Base UI** — React user interface (UI) components that provide common
  interaction and accessibility behavior while leaving styling to the app.
- <a id="tailwind-css"></a>**Tailwind CSS** — a tool that generates style
  rules for the classes used in an interface.
- <a id="playwright"></a>**Playwright** — a tool for driving real browsers
  in automated tests.
- <a id="hub-enrollment"></a>**Hub enrollment** — the process of registering a
  dispatcher host with a *hub*. A hub administrator approves which repositories
  and tracker queues the host may access. The host saves the hub's verified
  identity and receives a *host credential* and a *watch credential*.
- <a id="host-credential"></a>**Host credential** — the secret a dispatcher
  presents to the hub on its own behalf. The hub uses it to identify the host
  and limit its requests to the repositories and tracker queues it was approved for.
- <a id="pinned-hub-identity"></a>**Pinned hub identity** — the fingerprint of
  the hub's public signing key that a host verifies and saves at enrollment.
  The host uses the saved fingerprint to check that replies are signed by
  the hub it joined.
- **Portable core** — the part of the *hub* that holds all its logic and
  runs on every platform unchanged, because it reaches storage, request
  serving, scheduling, outbound calls and observability only through
  *ports*: it runs no subprocess, imports no module bound to one runtime
  and touches no local file, which a gate checks.
- <a id="port-and-adapter"></a>**Port and adapter (hub)** — a port is one small interface through which
  the *hub*'s *portable core* asks for something its platform provides,
  such as storage or a timer; an adapter implements every port for one
  platform and runs the core there. The Bun process uses SQLite and
  can run in a container. [Other deployments](design/hub-data.md#database-design)
  are under consideration.
  Unrelated to a *tracker adapter*.
- **Portability gate** — the check `bun run gates` runs
  (`scripts/check-portability.ts`) that keeps the *hub*'s *portable core*
  portable: starting from every file of the core and of its storage
  implementation and every shared module declared portable, it follows each
  import and fails on a `bun:` or `node:` module, a package not on its
  allowlist, or a reference to a runtime's own global (`Bun`, `process`,
  `Deno`), which the vendored bundles may not make either: only their
  `Buffer` references are accepted. It names the chain of
  imports that brought a shared module's use in. A type-only import is not
  followed, since it never runs.
- **World view** — what the *dispatcher* knows of the forge and the
  tracker (pull requests, checks, threads, queues, items), as opposed to
  what it knows of its own machine (its *machine view*). A tick reads it
  through one interface its caller can supply, which by default reads the
  forge and the tracker directly; every fact it returns carries its
  *freshness class*. On a *hub* it is kept once for every enrolled host,
  each fact with the version its source gave it.
- **Machine view** — what the *dispatcher* knows of its own host: the
  launches it made and their records, its sessions, its locks. It is read
  beside the *world view* and kept apart from it: a tick settles what the
  forge says by its launch records into a list of its own, and never
  writes what this host did into a fact the forge gave.
- **Freshness class** — how stale a fact of the *world view* may be when
  it is served from a copy rather than read at the source: at most 10
  minutes for an open pull request whose drive runs or is armed (active),
  at most 75 minutes for everything else. The third class, *gates a
  write*, holds the facts a write depends on (a *forge claim* and its
  read-back, the `hold` and `drive` labels, whether a pull request is ready
  to merge, a pickup's item): they are never served from a copy, and are
  read at the source when they are used.
- **Webhook** — a request a forge, tracker or chat tool sends to an
  address it was given, to say that something changed. It is signed with
  a secret both sides hold, so the receiver can check who sent it, and it
  can be lost, late, repeated or out of order, so a receiver that relies
  on webhooks also runs a *reconciliation sweep*.
- **Redrive** — asking a sender to deliver again a *webhook* that failed:
  the *hub* reads its GitHub App's delivery log every 10 minutes and asks
  GitHub to resend each delivery that failed or timed out (one it refused
  as over its rate, for one) and that it has not admitted, as long as the
  delivery is no older than the *reconciliation sweep*'s interval. GitHub
  does not resend a failed delivery on its own; Linear does, so its
  deliveries are not redriven.
- **Reconciliation sweep** — the *hub*'s slow, scheduled read of every
  target it serves (hourly by default, using conditional requests where the
  source honours them, which GitHub does not charge against its primary
  limit when the answer is "unchanged"; a tracker's query still spends its
  allowance), which corrects what *webhooks* lost or
  misordered. A change it finds that no webhook brought is counted as
  drift, the measure of whether webhooks can stay the main feed.
- <a id="recovery-epoch"></a>**Recovery epoch** — a monotonically increasing
  integer the proposed hosted *hub* keeps outside its database backup and
  restore set. The hub advances it on every restore before opening any
  listener. Every enrolled host or
  *integration runtime* fetches it through the hub-signed `POST /v1/epoch`
  challenge-response route and signs it into `X-Jig-Recovery-Epoch` on every
  enrolled `/v1/*` request, so any pre-restore signed proof fails closed even if
  its one-use nonce was never seen. See
  [host registration](design/hub-interfaces.md#registering-a-dispatcher) and
  [restore recovery](design/hub-protocol/ordering-and-recovery.md#restore-fence-recovery-epoch-and-reopening-predicate).
- **Change feed** — the *hub*'s signal that a target (a pull request, an
  issue) moved: a version per target that only grows, with the kinds of
  fact that changed (a push, checks, reviews, comments, labels, state). A
  host's dispatcher or drive waits on it from a cursor instead of polling;
  a woken dispatcher reads what moved through the hub, a woken drive from
  the forge. It
  carries no facts. Not the *source feed*, which serves records to a
  dashboard. See [design/control-plane.md](design/control-plane.md#the-change-feed).
- **Long poll** — a web request the server holds open until it has
  something to answer or a time limit passes, then answers; the client sends
  the next one at once. It waits for news without polling and passes every
  proxy and *tunnel*, which is why the *change feed* uses it.
- **Change log** — the *hub*'s record, per partition, of each time a
  target's version grew and which kinds moved, numbered in order. The
  *change feed* answers from it; it keeps 24 hours, so a subscriber away
  longer is asked to *resync*.
- **Cursor** — the token a *change feed* answer hands its subscriber,
  saying how far into each *change log* it has read and what it subscribed
  to. The subscriber sends it back unread on its next call; the hub signs
  it, so it cannot be forged or used by another host.
- **Resynchronization (resync)** — what the *change feed* asks of a
  subscriber whose cursor cannot say everything that moved: a first call, a
  cursor that expired, or a subscription the cursor did not cover yet. The
  subscriber treats each target named as moved in every kind once and reads
  it, then carries on from the fresh cursor.
- <a id="hub-claim"></a>**Hub claim** — what a *hub* grants one enrolled
  host before it launches a stage (a pull request's drive or follow-up, a
  tracker item's pickup) of one target, in front of the forge's and the
  tracker's own claims, which stay the fence: numbered by attempt, held
  under a *lease* that lasts 5 minutes and that the host renews about once
  a minute, and given to another host only once a *drain margin* after
  the lease passed. A host is granted at most the free slots its latest
  `hello` declared. See [plugin/hub/README.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#claims-and-leases).
- <a id="drain-margin"></a>**Drain margin** — the 60 seconds after a *hub
  claim* or *owner lease* passes during which its target stays the host's, so a host
  that stopped renewing stops acting before another host starts: the
  target lapses 6 minutes after the last renewal.
- <a id="claim-quarantine"></a>**Claim quarantine** — the minimum 6-minute
  window (a lease and its *drain margin*) after a *hub* starts on a new
  database or a restored backup during which the hub grants no new *hub claim*
  and admits no new managed effects or replayed claims. Opening normal
  admissions after a restore requires completing recovery-log replay, advancing
  the *recovery epoch*, waiting out the 6-minute quarantine, reconciling held
  uncertain effects, and verifying source bindings; during quarantine hosts may
  still fetch the epoch, handshake, report status, list held state, reconcile
  uncertain effects, or escalate them.
- <a id="owner-lease"></a>**Owner lease** — a renewable 5-minute grant to
  one enrolled host for a repository's owner duties. The host checks it
  before each effect and leaves a *drain margin* for effects to finish
  before a successor can start. See [repository owners](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#repository-owners).
- **Owner release proof** — a signed, time-limited designation that lets one
  enrolled host perform a repository's owner duties while the hub is offline.
  The dispatcher verifies it against its enrollment, credentials and private
  release state before each effect. See [repository owners](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#repository-owners).
- **Private release state** — owner-only state stored with a designated host's
  credentials that binds its *owner release proof* to the local enrollment.
  Losing it ends the proof's offline permission.
- **Disable generation** — the monotonically increasing version of a
  repository's owner-disable record. The hub uses the highest version in its
  database and disable file after a restore, so releases and undos remain in
  force.
- <a id="watch-credential"></a>**Watch credential** — a separate secret a
  drive pass uses to wait for updates on the hub's *change feed* for work
  within the host's approved scope, and to read its own pull request from
  the hub's copy. Waiting for updates and reading pull requests are its only
  permissions.
- <a id="host-self-enrollment"></a>**Host self-enrollment** — enrolling a
  dispatcher host with a *hub* by proving the contributor's identity and
  repository write access through the hub's human sign-in flow instead of
  waiting for a hub administrator to approve it. The hub verifies
  the contributor's repository write permissions, scopes the resulting *host
  credential* to those repositories, records the contributor as the host's
  owner and logs the enrollment in the audit trail. See
  [design/hub-enterprise-auth.md](design/hub-enterprise-auth.md).
- <a id="contributor-only-dispatcher"></a>**Contributor-only dispatcher** — an
  enrolled *dispatcher* host configured with `owner: false` (or `mode:
  contributor`) that runs drives, pickups and follow-ups only for the people
  its local `serve[]` list names, and never holds a repository *owner lease*
  or runs single-writer repository owner duties. Always-on owner hosts hold
  those duties while each engineer runs their own workstation dispatcher. See
  [design/hub-enterprise-auth.md](design/hub-enterprise-auth.md).
- <a id="host-owner-scoped-visibility"></a>**Host-owner-scoped visibility** —
  the *hub* source-feed rule that shows an authenticated contributor the
  *fleet* and *machine* details (capacity, accounts, walls, tick receipts and
  workspace paths) of their own enrolled hosts beside shared repository
  *public* work, without exposing any peer's private host. See
  [design/hub-enterprise-auth.md](design/hub-enterprise-auth.md).
- <a id="idp"></a>**IdP (identity provider)** — an external service that signs
  a person in and attests who they are (and optionally which groups they
  belong to) to another application, such as GitHub OAuth, Okta, Microsoft
  Entra or Google Workspace.
- <a id="oidc"></a>**OIDC (OpenID Connect)** — an identity layer built on
  OAuth 2.0 that lets an application verify a person's sign-in and claims
  through a signed *JWT* issued by an *IdP*, using standard discovery
  metadata and a public *JWKS*.
- <a id="jwt"></a>**JWT (JSON Web Token)** — a compact, signed JSON object an
  identity provider or front issues to assert claims about a signed-in
  subject, audience, issuer and expiry time.
- <a id="jwks"></a>**JWKS (JSON Web Key Set)** — a JSON document of public
  signing keys published by an *IdP* so a relying service can verify *JWT*
  signatures without sharing a secret.
- <a id="pkce"></a>**PKCE (Proof Key for Code Exchange)** — an OAuth 2.0 and
  *OIDC* extension that binds an authorization code to a per-flow secret
  verifier, preventing an intercepted callback code from being redeemed by
  another client.
- <a id="csrf"></a>**CSRF (cross-site request forgery)** — an attack in which
  a third-party web page tricks a signed-in person's browser into sending an
  unintended state-changing request carrying their session cookie.
- <a id="tls"></a>**TLS (Transport Layer Security)** — the cryptographic
  protocol that encrypts network connections and authenticates servers for
  HTTPS.
- <a id="saml"></a>**SAML (Security Assertion Markup Language)** — an
  XML-based enterprise single-sign-on protocol for exchanging authentication
  assertions between an *IdP* and a service provider.
- <a id="scim"></a>**SCIM (System for Cross-domain Identity Management)** — a
  standard REST protocol for automating user and group provisioning and
  deprovisioning from an enterprise directory.
- <a id="ed25519"></a>**Ed25519** — a public-key signature system. The hub signs its replies with
  its private key and hosts pin and verify its public-key fingerprint at
  enrollment. A *release manifest* is signed with such a key too.
- **Server-sent events** — a one-way stream of messages from a server to a
  client over one held web request. The hub may offer it as one transport for
  the *change feed*.
- **WebSocket** — a long-lived two-way connection between a client and a
  server. The hub may offer it as another transport for the *change feed*.
- **Tunnel** — a connection a machine opens outward to a provider, which
  then forwards requests from the internet for chosen paths to a port on
  that machine, so the machine needs no open inbound port. A *hub* uses
  one to publish its *webhook* path and nothing else; Cloudflare Tunnel
  and Tailscale Funnel are two implementations.
- **Resident job** — a scheduled job that runs until it is stopped rather
  than once per tick: its timer starts it again within a minute of it
  exiting, and it exits when the installed copy or its settings change, so
  the timer starts it on the new copy. On `main`'s retired release
  (`v0.442.5`), the *dispatch dashboard*'s reader ran this way.
- **Container image** — a packaged filesystem and the command to run in
  it, which a container tool (Podman, Docker) runs as a process kept apart
  from the host's other users and files.
- <a id="drizzle"></a>**Drizzle** — an object-relational mapper (ORM) for TypeScript: a
  library that declares database tables in code and builds typed queries
  against them, with drivers for SQLite, PostgreSQL and serverless
  databases, and `drizzle-kit`, its tool that writes migrations. The *hub*
  keeps its tables through it.
- <a id="hub-partition"></a>**Partition (hub)** — the unit of data a
  *hub* can change atomically. Repository facts, host reports and the
  directory have separate partitions. The [hosted proposal](design/hub-data.md#storage-and-retention)
  keeps all coordinated work for one instance in a shared work partition.
  Each operation runs in one partition, even if several share a database.
- <a id="copied-snapshot-rows"></a>**Copied snapshot rows** — one way a
  *hub* keeps a published snapshot stable: when a snapshot is published, the
  read model joins the relational tables scope-first and copies each
  authorized row body into `query_row`, and later pages read only that table.
  The [storage design](design/hub-storage/README.md#choosing-a-snapshot-representation)
  keeps it as the default over [pinned immutable versions](#pinned-immutable-versions).
- <a id="pinned-immutable-versions"></a>**Pinned immutable versions** — the
  other way: a snapshot stores the sort key, the row's identifier and its
  version, and
  a change writes a version row (typed sort keys and the body, version = work
  sequence) that stays until the last snapshot pointing at it expires. The
  [storage design](design/hub-storage/README.md#choosing-a-snapshot-representation)
  compares it with [copied snapshot rows](#copied-snapshot-rows).
- **In-flight read** — the row that lets one unit of the *hub*'s work at a
  time read a target (a pull request, an issue) through from its source: a
  unit takes it before reading, with a deadline 30 seconds away, and
  another unit that finds it held waits for the result in storage instead
  of reading again; once the deadline has passed, it is taken over.
- **Job lease** — the row that keeps two runs of one of the *hub*'s
  scheduled jobs from overlapping: a run takes it before its first step,
  renews it as it stores its progress after each step, and gives it up
  when the job is done. A run that finds it held does not run; one that
  stopped leaves it to lapse, and the next run resumes from the progress
  it stored.
- <a id="clock-source"></a>**Clock source** — the service a unit of work
  asks for the current time, elapsed time or a wake-up. A test can advance
  a simulated clock to exercise deadlines without waiting.
- <a id="secret-reference"></a>**Secret reference** — a name that an
  authorized process can resolve to a credential. The configuration
  names the credential without containing its value.
- <a id="logtape"></a>**LogTape** — a logging library for JavaScript and
  TypeScript. It can attach a request's context to each record and route
  records by category to a chosen destination.
- <a id="opentelemetry-and-otlp"></a>**OpenTelemetry and OTLP** — OpenTelemetry is an open standard for a
  program's telemetry (logs, metrics and spans); OTLP, the OpenTelemetry
  Protocol, is the protocol that sends it to any collector that speaks it. The *hub*'s process adapter exports its
  signals this way.
- <a id="hub-health"></a>**Hub health** — the *hub*'s one answer to "how
  is it doing": each scheduled job's class (green, degraded, red, *stale*
  or running), each feed's age, each budget, each threshold the hub is
  held to (how late deliveries are applied, how slowly hosts are answered,
  how much it reads through and spends) and its optional sinks' last
  results, with an overall class, the worst of them. Hosts and the
  dashboard read it
  ([design](design/hub-observability.md)).
- <a id="fleet-health"></a>**Fleet Health** — the Relay app's view of the
  viewer snapshot's `health` summary and `host.capacity` pages. It shows
  capacity, 24-hour token usage, account limits, [active holds](#hub-hold),
  [degraded sources](#degraded-source) and [escalated effects](#escalated-effect)
  within the viewer's access. An unreported reading appears as unknown.
- <a id="hub-hold"></a>**Hub hold (active hold)** — an entry in
  `health.hubCircuitBreakers.holds`. After an outbound call exhausts its
  retries, the Hub's circuit breaker suspends calls in that scope and
  records the cause, how long the hold has been active and when to probe
  again. A due hold with an unknown result stays active until a validated
  probe closes it.
- <a id="repair-place"></a>**Repair place** — one of the three slots that
  taken-over pull requests share across the hub's repositories. While all
  three are held, the hub pauses automatic takeovers of listed authors' pull
  requests ([Hub README](packages/hub/README.md#take-over-what-listed-authors-open)).
- <a id="degraded-source"></a>**Degraded source** — a source named in
  `health.degradedSources[]`: a repository or tracker with a read that the
  Hub still owes itself, that it cannot read now, or that it never listed to
  the end. [Fleet Health](#fleet-health) shows it as degraded.
  An empty list says that no source is short of facts only beside
  `health.hubCircuitBreakers`, which a viewer without `health.read` does not
  get.
- <a id="escalated-effect"></a>**Escalated effect** — a Hub-managed effect
  whose outcome needs a person to settle. The Hub counts these effects in
  `health.escalatedEffects`.
- **Percentile** — the value a given share of samples stays at or under:
  the 95th percentile of a latency is the time 95 of every 100 calls took
  at most, which, unlike an average, shows the slow tail a few calls meet.
- **Emission coverage** — the check that every metric a program's
  registry declares is really emitted: a test runs the program over
  fixtures and fails on a declared metric no run emitted. M11's
  no-dark-instruments check reads only the registry, so it proves each
  metric names a source, not that the source sends it.
- **Optional sink** — a place outside the *hub* its signals can be sent
  to, off unless a setting names it: an OTLP collector, an external
  heartbeat monitor. A sink that is set is a claim the signals arrive, so
  the hub checks it when it starts and after each sweep, and reports it
  degraded until it answers.
- **Notification channel** — one way the *dispatcher*'s notices reach a
  person: a workspace card in Orca, an *incoming webhook*, a team's chat.
  The tick sends each notice through every channel a machine enables and
  keeps a record per channel of what was delivered
  ([design/chat.md](design/chat.md)).
- **Incoming webhook** — an address a chat tool or a push service (Slack,
  Discord, ntfy) gives out so that a program can post a message to one
  channel or topic with a single web request. Whoever holds the address
  can post, so the address is a credential. The *dispatcher*'s `webhook`
  *notification channel* posts to one; it is the opposite direction of a
  *webhook*, which a system sends to a receiver.
- **Chat bridge** — the one process that turns a person's click or command
  in a team's chat into one request to a station. It runs inside the *hub* or
  on a host that is not enrolled, connects out to the chat tool and listens
  on no socket ([design/chat.md](design/chat.md)). The Hub's Slack bridge
  uses [Socket Mode](#socket-mode) and looks up the caller's [chat-link](#chat-link).
- <a id="socket-mode"></a>**Socket Mode** — the Slack connection mode in
  which an app uses `apps.connections.open` to open an outbound WebSocket
  and receive events and interactive actions without a listening endpoint.
- <a id="chat-link"></a>**Chat-link** — a record in the Hub's
  `event_record` directory family that links a Slack workspace user to a
  verified forge login and a Hub principal. It records when the link
  started and when it was revoked, if applicable.
- **Device grant** — how a host enrolls in a *hub*: the host prints a short
  code, a person who administers the hub approves it, and the host receives a
  credential of its own, bound to the repositories and queues that person
  approved.
- **Incarnation** — the id a *dispatcher*'s state database got when it was
  created. A *hub* uses it to tell a host's records from those of an earlier
  database of the same host.
- **Worktree incarnation** — which creation of a worktree at a path a record
  was taken on, so a worktree removed and recreated at the same path is a
  new one. Not the *incarnation* of a dispatcher's database.
- **Capabilities** — named flags a call to the *hub* carries, and the hub
  answers with its own, so either side adds a feature without changing the
  other.
- **Offer policy** — how the *hub* orders the work it offers a host with
  free slots: an ordered list of named rankers declared as data in the
  hub's settings, ties in one broken by the next, with built-in rankers
  (the queue's order, the host that already holds the work, free slots)
  and a `command` ranker that runs a program the hub's settings name. A
  repository may choose one of the hub's named policies. See
  [design/control-plane.md](design/control-plane.md#how-offers-are-ranked).
- **Shared control plane** — one service that serves many hosts' *dispatchers*:
  it keeps one *world view* of the forge and the tracker for all of them,
  fed by their *webhooks* and a *reconciliation sweep*, puts claims with
  leases in front of the forge and tracker claims, notices a host that
  stopped, serves the *source feed* of every host's work and may offer work
  to a host with free slots, in the order an *offer policy* gives. Each host's *dispatcher* is Jig's first
  *control plane*; Jig's shared one is the *hub*. In the released plugin,
  use is optional, a host keeps authority over what it did and
  its own credentials, the forge and tracker claims stay the fences, no server timer rewrites a
  host's work, hosts call it and it calls no host, and a person's act
  carries that person's credential. See
  [ADR-0016](docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
  and [design/control-plane.md](design/control-plane.md).
- **Source feed** — the protocol through which one *dispatch dashboard* reads another
  machine's records: a snapshot, then the changes since a cursor, each
  record in its *record envelope* and stamped with the host it came from
  and a visibility class (safe on the forge, for one person's machines, or
  for this machine only). The *hub* serves it over HTTPS, from what its
  hosts report; without a hub a dashboard reads its own machine only. Not the
  *views API*, which a page uses to talk to its own server. See
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard).
- **Fleet view** — what a viewer whose *hub* grant is `all` reads of the
  *source feed*: every repository, and what each host runs (accounts, slots,
  workspaces, paths, receipts). A viewer whose grant lists repositories reads
  their public facts only, and counts made from those
  ([configuration](https://github.com/jig-harness/jig/blob/b3a8d39b8e4076dc4fb07c5ab69764d478a64eaa/plugin/CONFIGURATION.md#the-hubs-settings-file)).
- **Team** (Hub) — groups of the identity provider and shared *machines* that
  their members see in the *hub*. A group's entry in `groupGrants` turns this
  view on with `"fleetScope": "team-scoped"` and `health.read` or `fleet.read`,
  showing those machines' slots and work on that group's repositories while
  hiding accounts and runner names ([Teams](packages/hub/README.md#teams)).
- **Views API** — the protocol between the *dispatch dashboard*'s page and the server that
  serves it: a `hello` that names the protocol version, the viewer and each
  source's state; the reads that draw each view, Needs you and Running
  among them, and each
  *piece of work*'s page; and a stream of changes the page resumes from its
  last cursor. Every answer is a value or a coded failure
  ([ADR-0012](docs/adr/ADR-0012-failures-as-values.md)). The page talks to
  no other machine; its server reads the others through the *source feed*.
  See [design/dispatch-dashboard.md](design/dispatch-dashboard.md#the-views-api-from-a-page-to-its-server).
- **Notices workspace** — the workspace the *dispatcher* keeps per
  repository, on a branch of the default branch, where every notification
  for that repository goes, unless the repository names another workspace
  for them (`dispatch.notices_branch`). It never
  launches an agent into it; it only writes its comment and marks it
  unread for a person to read. Once it has been read for
  `dispatch.notices_linger`, or it is unread and every cause it carries is gone, the
  dispatcher removes it with its branch, unless it holds anything a person
  made.
- **Observe lock** — the lock a *dispatcher* *tick* holds on a repository
  while it reads it and until it is done acting on it, so no other tick
  acts on that repository from reads made before this one acted. It is one
  per repository path, and a second one per forge repository, so two
  checkouts of one repository exclude each other. A tick never waits for an
  observe lock: a repository another tick holds is left to that tick and
  named on the receipt. Taken before the *act lock*.
- **Act lock** — the one lock (`tick.lock`) a *dispatcher* *tick* holds
  while it acts: plans, launches and writes labels. One tick acts per
  machine; a tick waits for it up to two minutes. Taken after the tick's
  *observe locks* for its reads, and the only lock a tick waits for. Its
  close tries the observe locks of repositories it did not read, without
  waiting.
- **Dispatched mark** — the line that says the *dispatcher* started a
  session in a workspace: a short mark, the stage, the key and the *launch
  record*'s id (`⚙ dispatched · rearm #456 · launch <id>`). It is kept in
  the workspace's comment and on the launch record, and a workspace the
  dispatcher creates is named by its first part (`⚙ dispatched · rearm
  #456`). A person may rename the workspace; the mark outlives the name,
  so the workspace still reads as dispatched.
- **Run tab** — a terminal tab Jig opens in a workspace to run a drive or
  another stage of the line: one `drive-pr` arms a drive in, or one the
  *dispatcher* launches into. Jig records each one it opens. A run the
  dispatcher launched closes its tab however it ended, a park and a
  failure included, since its closing report keeps what the tab showed, and
  the dispatcher closes the tab of a run whose wrapper died before it could.
  A drive armed in a tab closes it when it ends with nothing for a person
  (converged, merged, taken over, re-armable, stopped by a person); one that
  parks or fails keeps its tab, and the next run for the same pull request
  or item closes it. `jig gc` closes one whose run was killed, or that
  nobody returned to, once it has been idle past its guard. A tab a person
  opened, or a terminal someone typed a command into, is never closed.
- **Pull request state labels (dispatch labels)** (after their setting `dispatch.labels`) — the labels that show where a pull request stands,
  from any forge client, and through which a person steers its drive and
  the *dispatcher*: off unless a repository turns them on, all under one
  prefix the repository picks (`jig:` by default). Each driven pull request
  carries one state label (driving, converged, parked, stale, *held*,
  followed-up, followup-failed), projected from its drive ledger by one
  mapping the drive, the follow-up and the dispatcher's tick share, each
  writing when what it owns changes: the drive when it writes its ledger
  (driving, converged, parked), the follow-up
  when it ends (followed-up, followup-failed), and the dispatcher at every
  *tick*, which also writes stale (a drive the dispatcher re-drives or
  re-arms) and held (from the *serialized areas*) and corrects any label
  that disagrees. Beside the state the tick writes the *readiness label*.
  No writer reads a state label to decide what to start, and none creates
  one: a one-time setup does. Where
  a repository names a `blocked` tracker state, the same projection moves
  the items a parked pull request links to `blocked`, and back once its
  drive runs again. Beside
  them the dispatcher keeps marker labels without the prefix: the
  *owed-steps label* and `automation` (*automation pull request*). A person
  adds the commands: `drive` asks the dispatcher to drive a pull request
  that has no drive yet, and `hold` stands the dispatcher and the drive's
  own label writes down from a pull request until the person removes it
  (it means only "don't drive": a held pull request can still be ready to
  merge, and the tick adds it no state that promises the dispatcher will
  act).
- **Readiness label (`jig:ready`)** — on `main`'s retired standalone
  dispatcher (`v0.442.5`), the merge signal label that the *dispatcher*'s
  *tick* granted a pull request from facts read on its head, whatever route
  finished it (a converged drive or work finished by hand): no conflict,
  every required check green, no unresolved review thread, nothing waiting
  on a person, not a draft, the named reviewer app's check on the head
  neither missing nor failed, and no drive running. It mirrored the
  *dispatch board*'s Ready to merge and sat beside the state label (so a
  pull request a drive finished carried `converged` and `ready`), and the
  tick withdrew it when a fact stopped holding (a push, conflict, failed
  required check, new thread or park, or return to draft; falling behind the
  base did not). On `hub-1.0`, the hosted hub tracks merge readiness without
  projecting `jig:ready`.
- **Adoption rule** — a repository's opt-in (`dispatch.adopt`) under which
  the *dispatcher* drives its own recent pull requests without anyone
  labelling them: an open pull request with no drive ledger, opened by one
  of the rule's authors and updated within its window, is armed as if a
  person had put the `drive` label on it. An *automation pull request* is
  armed only while it needs work.
- **Automation pull request** — a pull request a bot or a workflow opened
  (a regeneration, a sync, a dependency update) rather than a person: it
  carries a label of the `automation:` family, which the workflow applies
  to name its job (`automation:docs-sync`), or the generic `automation`
  label, which the *dispatcher* puts on a bot's pull request that has none
  (a bot the *adoption rule* names is the host's own identity, not
  automation). The dispatcher drives one, adopted or re-driven, only while
  it needs work (a failed check, a conflict with its base, an unresolved
  review thread) and leaves a healthy one for a person to merge, unless its
  bot is *trusted automation*.
- **Trusted automation** — a bot a repository names in
  `pull_requests.trusted_automation` (a dependency bot such as Renovate or
  Dependabot) whose converged pull requests count as the repository's own
  for the *Ready predicate*, so they reach merge now instead of approve
  first, but only while the change stays within what the bot is trusted to
  change: its head in the repository, every commit by an allowed author (the
  bot or a listed committer), each signed unless the entry says
  `signed: false`, every file within the entry's paths, and, where
  set, an allowed update type; the exception also needs the repository to name
  a reviewer app. With `dispatch.adopt` on, the dispatcher also adopts its
  same-repository pull requests while healthy, recently updated and not held
  (the [configuration guide](plugin/CONFIGURATION.md) has the complete rules). The bot's identity
  is trusted; the third-party text it carries is not.
- **Owed-steps label** — the repository's manual-operations label
  (`issue_tracker.labels.manual_ops`, `manual-ops` by default) on a pull
  request: its description's `## Out-of-tree follow-ups` section lists a
  step a person still takes outside the code. The *dispatcher* sets it from
  the description at every *tick*, and a merged pull request keeps it until
  every step is checked off or its follow-up is done. The same label on an
  issue marks the issue's own manual steps.
- **Serialized area** — an area of a *change-area catalog* marked
  `serialize: true`: its pull requests conflict with each other whenever
  two of them move at once (a migrations folder, a schema), so the
  *dispatcher* drives them one at a time, the one closest to merge first,
  and starts no pickup whose *footprint* reaches the area while other work
  in flight touches it.
  A person adds the mark, usually after the conflict history report
  proposes it for a *conflict hotspot*; the dispatcher never adds one.
- **Held (pull request)** — a pull request in a *serialized area* waiting
  for the one ahead of it to merge: the *dispatcher* starts no drive on it
  until it leads, reports it as `held: serialized behind #N in <area>`
  and, with *dispatch labels* on, labels it `held`. A drive a person arms
  on it still runs. Not the same as a person's `hold` label, which stands
  the dispatcher down from a pull request altogether.
- **Dispatch board** — the *dispatcher*'s dashboard view of every pull
  request and item it reads, in one column each (coming, picking up,
  driven, needs you, ready to merge, merged), placed again from the records
  at every *tick*, so work moves in any direction and is never moved by
  hand. **Ready to merge** groups the pull requests a person can merge by
  the next known act, by either route: the drive converged at the head it
  verified, or the pull request was finished by hand with nothing waiting
  on a person (the facts route); the
  forge itself witnesses a review of that head (a reviewer app's check run,
  or a person's approval where none is configured; a pull request still
  owed that approval waits in approve first), it does not conflict, is
  not a draft, and has no unresolved review thread. Merge now confirms
  branch protection permits merging; approve first identifies a known
  approval need and requested reviewers, with other protection rules unread
  and further requirements possible. Update next identifies the next branch
  to update, with any known approval need shown.
  Planned: [ROADMAP.md](ROADMAP.md) item 36.
- **Command palette** — the search box a page opens over its content from a
  key, where typing narrows a list of places to go and commands to copy and
  Enter runs the chosen one. The *dispatcher*'s dashboard opens it on Ctrl-K (⌘K); it
  lists the views and the cards and commands on Merge, Needs you, Running and
  Queue.
- **Roving focus** — keyboard focus kept on one item of a group at a time:
  Tab enters the group at that item and leaves it at the next control, while
  other keys (j and k on the dashboard) move the focus to a neighbour. The
  *dispatcher*'s dashboard uses it over a view's cards.
- **Ready episode** — one unbroken period a pull request spends in the
  *dispatch board*'s Ready to merge column at one verified head. A pull
  request that leaves (a check fails, a thread opens, a hold is added) and
  re-enters at the same head starts a new episode, so each period's wait
  is counted on its own and its event rows share one key: the pull
  request, the head and the tick that saw it enter. Not the once-per-head
  `ready` notification record, which keeps a person from being told twice
  about the same head however many episodes it has.
- **Outcome log** — the *dispatcher*'s permanent record of how each session
  it started ended, a table of its state database with a text copy of one
  file per month: one row per session with its stage, repository,
  account, duration and an outcome class from the closed list the
  dispatcher's design defines, among them converged, quota wall, parked
  for a person, arm pending (a follow-up waiting on a *follow-up arm*
  still pending), stalled and died; a stop no class in that list fits is
  logged as `unknown` with its last state, never dropped. Beside those
  rows it holds one event row per notification it delivered and per nudge
  it attempted (for a stalled pickup, a double claim or a stage drift),
  except for a notification about the stop of a session it started, which
  its row for that session already covers. One dashboard filters
  it; it is never rendered into a report file.
- <a id="delivery-goal"></a>**Delivery goal** — a measurable
  product-effect claim a change makes, captured at shaping before the
  intervention: its intended effect, scope, baseline (value, unit and
  window), expected direction, tolerance for regressions, comparison
  window, owner, due date and conditions for reconsidering the decision;
  a change with no measurable product effect states why no
  [outcome check](#outcome-check) is owed. In the proposed handoff, not
  yet built, the post-merge stage links the intervention once to a
  Procedures outcome record, and the later check records improved,
  regressed or inconclusive there
  ([the outcome check study](design/outcome-check-study.md)).
- <a id="outcome-check"></a>**Outcome check** — the later measurement of
  a [delivery goal](#delivery-goal) against its baseline over a comparison
  window comparable through overlap-aware admission: merged-pull-request
  conflict share, validation waits and the same completed-work
  denominator. It is pending before its due date, overdue after it
  without a live observation, improved, regressed or inconclusive; a
  historical replay never settles a live obligation and a live repeat
  observation reopens a finding without triggering its own fix. The
  proposal records it once in a procedure's outcome record, kept separate from
  normal delivery closure and from live verification, which says what the
  deployed environment did at the merge; it is not a delivery metric
  ([M11](modules/M11-process-observability/README.md)).
- **Failure ledger** — the *dispatcher*'s count of what failed in a row,
  a table of its state database: one row per action it retries on its own
  (a label write, a notification's delivery, a nudge, a claim end), per
  repository whose turn failed and per scope of its ticks that exited 1,
  with the count, since when and the last reason. It paces the retries of
  an action that keeps failing and tells a person once the count passes a
  threshold; it never says what to do, which each tick still derives, and
  a row goes when its action succeeds or is no longer wanted.
- **Quiet (failure-ledger row)** — the state of a single-repository tick's
  row in the failure ledger after a tick that read that repository whole
  exited 0: the row keeps its count but nothing escalates it, and its notice
  retires with its suppression record, until a tick of its own scope fails
  again. Quieting differs from clearing, which removes the row and its count
  when a tick of that scope itself exits 0, and from notification
  suppression, which only holds back a repeat of a notice already told.
- **Recurring class** — a bad outcome class (any but converged, merged,
  parked for a person and arm pending) of one stage on one repository in the *outcome log* on
  at least three of the last seven days of the host's clock, counting the rows
  of ended sessions and the event rows that carry a class, such as a drive
  stopped for a person; a drift carries none and never recurs in this sense.
  The *dispatcher*'s dashboard lists each one, and where *reflection* is on
  the dispatcher records each as one finding in the *reflection store* per
  week, which a person decides on in a review.
- **ISO week** — a week as the ISO 8601 date standard numbers it: Monday to
  Sunday, written `2026-W45`, and belonging to the year that holds its
  Thursday, so the days around a new year can fall in the other year's week.
  The *dispatcher* records a *recurring class* once per ISO week on the
  host's clock.
- **Stage drift** — a running stage falling short of what it is expected to
  achieve: a review drive whose open threads do not fall across rounds, a
  pickup that has not opened a pull request in time. The *dispatcher*
  reports drift and tells a person once; it never acts on it.
- **Nudge** — a fixed prompt the *dispatcher* may send by itself, from a
  closed set with one entry: "continue" to a session it started that is
  waiting at its prompt after a usage limit that has since reset. Anything else a stuck
  session needs goes to a person.
- **Waiting episode** — one stretch of a session the *dispatcher* started
  waiting at its prompt behind a usage limit, kept on that session's launch
  record: the wall's observation time and reset, and whether the session's
  last record is still the wall. A new observation time starts a new
  episode; the *nudge* is sent at most once per episode.
- **Load factor** — how full the *dispatcher*'s host is, as the fill of
  its fullest gauge against that gauge's limit: memory, the processors, the
  disk, the queue for the machine-wide test lock, the forge's rate limit
  and the accounts' free *slots*. A *tick* starts a session only while every
  gauge stays under its limit with that session counted, and a new pickup
  never takes the last unit of room, so the drives that turn earlier work
  into merges keep running. It reports what it would hold before a person
  turns the limit on ([load factor](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- **Footprint** — the paths an issue is expected to touch, predicted
  before the work starts and kept as a record on the issue, with who
  predicted it: the pickup once it has read the code, a scout, the planner,
  or the filing of the issue from a diff. The *dispatcher*
  compares it with the files of open pull requests to tell work that will
  collide from work that will not
  ([overlap-aware admission](design/overlap-aware-admission.md#the-footprint-record)).
- **Overlap cost** — the conflict-resolution rounds starting an issue is
  expected to bring, from the paths its *footprint* shares with the work in
  flight and how often merges of those paths conflicted. The *dispatcher*
  starts work with no overlap first and colliding work when capacity is
  left, so overlap orders work and never leaves a slot unused
  ([overlap-aware admission](design/overlap-aware-admission.md#the-overlap-cost)).
- **Overlap bound** — how many pieces of work in flight may change one file
  before the *dispatcher* puts more work on that file behind everything
  else that is ready. It applies across all
  work, and like the *overlap cost* only orders: work over the bound still
  starts when nothing else can take a free slot
  ([overlap-aware admission](design/overlap-aware-admission.md#the-overlap-bound)).
- <a id="expedited-pickup"></a>**Expedited pickup** — a pickup whose priority
  the repository lists in `dispatch.overlap.expedite` (`[urgent]` by
  default): overlap admission never delays it, so it goes to tier 1 whatever
  its *overlap cost* or the *overlap bound*, and a *serialized area* does
  not hold it behind an open pull request (a pickup in flight or planned
  ahead of it still holds it). The standalone dispatcher's receipt marks it
  `expedited` only when its priority let it pass an overlap that would
  otherwise have placed it below tier 1 and neither its patience nor a
  promotion had already cleared it; bypassing an open pull request hold in a
  serialized area alone leaves no mark there. The hosted *Hub* calls a pickup
  expedited by its priority, whether or not it passed anything
  ([overlap-aware admission](design/overlap-aware-admission.md#expedited-pickups)).
- **Validation capacity** — how many validation runs a host can finish
  within the time a pass can wait for its turn: the runs the machine-wide
  test lock lets through at once, times that wait, divided by how long one
  run takes. The runs still to come from the passes already started count
  against it. A gauge of the *load factor*, so the *dispatcher* starts no
  more passes than the host can test in time
  ([overlap-aware admission](design/overlap-aware-admission.md#validation-capacity)).
- <a id="start-limit"></a>**Start limit** — a rule that holds new starts
  while the stage after them is full, so a line starts no more work than its
  slowest stage can finish. Where that stage is a person, it holds new
  pickups while enough work waits for them and the oldest has waited long
  enough, and resumes once the queue drains to a lower depth. It never
  holds what empties the queue: drives, conflict repair, merges and
  follow-ups. Jig enforces none; its practice and an experimental study
  come first
  ([M12](modules/M12-parallel-agent-ergonomics/README.md#limiting-starts-at-the-slowest-stage-a-worked-example)).
  Not the *load factor*, which holds starts while the host itself is full.
- <a id="censored-wait"></a>**Censored wait** — a wait whose start or end
  the record did not see: still open when the record ends, already open
  when it begins, or begun somewhere in a stretch the record cannot speak
  for. It is counted with the bound the record gives, such as "open at
  least this long", never dropped and never closed at the record's edge, so
  a measure of waiting keeps the longest waits
  ([M11](modules/M11-process-observability/README.md#counting-waits-without-dropping-open-work)).
- <a id="lost-readiness"></a>**Lost readiness** — a ready pull request
  ceasing to be ready before anyone merged it, so it is driven again: it
  fell into conflict with its base, or its head moved past the one its
  checks verified. Counted by cause and per merged pull request, it
  is what a slow review queue costs beyond the wait itself
  ([the study](design/review-capacity-study.md#what-counts-as-waiting-on-a-person)).
- **Served person** — a person a *dispatcher*'s host works for, named with
  their forge logins and tracker identities in the host's own dispatch
  file. An open item a person with write access assigned to them, and each
  unassigned item under an epic assigned to them, is ranked and picked up
  beside the *factory identity*'s, and the pickup keeps them as the
  item's assignee ([served pickups](plugin/README.md#the-dispatcher)).
- **Released epic** — an epic assigned to a *served person* or the
  *factory identity* whose own state is one a claim may start from
  (`do_item.claim_from`), or in progress. Its children that have not
  started are picked up as if they were in that state, so a person who
  moves the epic need not move each child; a child that is blocked, held,
  or outside the epic's execution plan still waits
  ([served queues](plugin/CONFIGURATION.md#dispatch)).
- **Ready pool** — the tracker states a team leaves validated items in,
  unassigned, for whoever takes them first. A repository names them in
  `dispatch.pool.states`, and the *dispatcher* picks up an item there when
  the person who made the latest move into its state can write to the
  repository; the pickup's claim assigns it to the *factory identity*, and
  the claim marker decides between hosts that take the same item
  ([dispatch.pool](plugin/CONFIGURATION.md#dispatch)).
- <a id="steward"></a>**Steward** — the agent pass a *dispatcher*'s host starts when a
  repository's *judgment backlog* holds work no pass has judged, to read
  what is stopped and waiting on the line and propose what to do about it:
  re-arm a drive once when its logs show a passing cause, frame a need that
  arrived with no framing with its *act*, fill in a missing priority, size
  or type, order the queue, and record why a run that left no *closing
  report* fell short, from its *transcript copy*.
  It writes records from a closed list, and the next *tick* carries them
  out under its own guards. It never merges, answers a parked question,
  re-arms a drive a person stopped or held, writes code or sends a session free
  text ([steward](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/skills/steward/README.md)).
  *Avoid:* orchestrator.
- **Judgment backlog** — the work in one repository that no rule of the
  *tick* settles and no *steward* pass has judged yet: a stalled pickup or
  failed follow-up with no running session, a stopped drive a re-arm could
  resolve, an ended pass that recommends a resume, a queued item missing a
  facet, a need with no framing, a run that ended without a *closing
  report*. The steward starts only when it holds a
  member no earlier pass saw
  ([the steward's trigger](design/dark-factory-dispatch.md#the-stewards-trigger)).
- **Steward remit** — the record kinds a *steward* may submit for a
  repository on a host: today, a re-arm, a resume, a need, a facet, an
  order and a run's cause. The planned widening lets a host add record kinds that settle a
  stalled pickup, re-drive once more after a flaky check or re-run a run's
  failed jobs. Each would apply only when the *tick*'s own reads confirm it
  (`steward.remit`), and a repository whose autonomy ceiling is `attended`
  would turn such a record into a decision for a person
  ([the implementation plan](design/need-classes.md#the-stewards-remit)).
- **Priorities record** — a versioned declaration (`priorities/v1`) of
  objectives, their purposes, end states, owners, classes and shares at site,
  repository or individual level; a repository's is `.config/priorities.yaml`,
  and a host's individual one, the *individual priorities file*, is
  `$JIG_HOME/priorities.local.yaml`, never committed, which overrides on that
  host the record of each repository it names. Both are checked by the
  `priorities` skill. A mechanical ranker reads it with a
  tracker snapshot and the host's *lane* weights to propose a reproducible
  shortlist; a person picks from it.
  See [the design](design/priorities-and-overview.md) and
  [the fields](plugin/CONFIGURATION.md#the-priorities-record).
- **Steward record** — one of the closed records a *steward* pass submits
  for the *tick* to apply: its kind (a re-arm, a resume, a need's framing,
  a missing facet, a queue order or a run's cause), the kind's own fields,
  and a reason in the steward's words. The tick checks each against what it
  reads itself before acting on it, and refuses one whose facts no longer
  hold ([plugin/protocol/steward-records.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/protocol/steward-records.md)).
- **Priority lane** (lane, in the priorities design) — one kind of work that
  competes for starts: Urgent issues first, then High-priority bugs, then the
  weighted lanes (other bugs and the core, tactical and peripheral objectives)
  that share the remaining starts in proportion to their
  weights. A weight of 0 takes a lane out of rotation. A weight divides
  starts over time and never reserves a slot; how many sessions run at once
  follows the host's load and its accounts' remaining quota. Not the *lane*
  of an *execution plan*.
  See [lanes and their weights](design/priorities-and-overview.md#lanes-and-their-weights).
- **Peripheral floor** — the *priority lane* weight of peripheral objectives,
  read as a minimum: a share the lane could not use while none of its work
  was ready is owed to it later that week and carried into the next week,
  then dropped.
  See [computed ranking](design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist).
- **Weights file** — a host's own file, `$JIG_HOME/weights.local.yaml`, never
  committed, that sets each *priority lane*'s weight, each subscription
  account's share of new launches, and host-local *repository start policy*
  overrides. The *dispatcher* reads it on every *tick*, so a change takes
  effect without a pull request or a restart; a missing file or entry means
  the defaults.
- **Repository start policy** — a repository's constraints on starting
  unallocated work and selected bug work when a host enables priorities
  enforcement. It lives in the repository configuration and a host can
  override its individual settings in the *weights file*.
  See [lanes and their weights](design/priorities-and-overview.md#lanes-and-their-weights).
- **Brief profile** — a file of extra instructions the host adds to a
  worker's brief. A host can choose one for a role or for a *model family*,
  a group of model identifiers the host lists together
  ([host workers](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#host-workers)).
- **Person profile** — one person's own preferences on a host, planned to
  hold their time zone, their routine with its timed override, and how chat
  reaches them (direct messages, quiet hours). It is a host-local file,
  never committed and never sent to a *hub*: `$JIG_HOME/person.yaml` on a
  machine one person uses, or the file `serve[].profile` names in the
  [machine file](plugin/CONFIGURATION.md#the-machines-dispatch-file)
  (`$JIG_HOME/dispatch.yaml`) on a host serving several. It holds no
  authorization and no priorities: `serve[]` keeps who the host serves, and the individual
  *priorities record* has a file of its own
  ([ADR-0028](docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).
- **IANA time zone** — a time zone named by a region and city from the
  time-zone database IANA (the Internet Assigned Numbers Authority)
  publishes, such as `Europe/Berlin`. Unlike a fixed offset (`+02:00`), it
  follows the place's daylight-saving changes, which is why a schedule in a
  *person profile* names one.
- **File draft** — the proposed record of an issue a progress review
  suggests, prepared through the filing skill's checks (type, priority,
  duplicates, scope) and kept with their evidence and age. It is not an issue
  and reserves no tracker key; a person's File act rechecks it and only then
  creates the issue as themselves
  ([design](design/priorities-and-overview.md#actions-the-persons-browser-makes-one-write)).
- **Steward approval** — the proposed record of a person's approval or refusal
  of one steward proposal, pinned to the proposal id and its digest and target
  revisions. It carries no authority beyond the tick's own guards: the tick
  re-reads them before it applies anything, and a stale proposal is refused
  ([design](design/priorities-and-overview.md#actions-the-persons-browser-makes-one-write)).
- **Allocation owner** — the first objective matching an item at a priorities
  level. That objective alone counts the item's start toward its share and the
  *peripheral floor*; other matching objectives show it for reporting only.
  See [computed ranking](design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist).
- **Allocation charge** — the one record a successful pickup claim leaves of
  its start, keyed by the claim: its *priority lane*, its *allocation owner*
  at each level and the lane weights read for it. The week's counters, and so
  the *peripheral floor*, are derived from the charges; a replayed claim
  charges nothing more.
  See [computed ranking](design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist).
- **Progress review** — the scheduled or on-demand review that reads a
  mechanical digest of declared objectives, tracker progress and the line's
  records, and proposes findings and systematic fixes across items: a trial
  the host turns on with `progress_review` in its machine file, which the
  `priorities` skill also runs on demand. It never picks, starts, answers,
  re-ranks or files; the steward keeps individual stopped items.
  See [the design](design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts).
- <a id="need-class"></a>**Need class** — a *need* is one thing the *dispatcher* hands a person,
  shown on the dashboard's What needs you. Its class is the kind of wait it
  is (a spent CI repair, a stalled pickup, a blocked release, a host
  fault), and each class has a place where it is settled: stopped at its
  source, by the *tick*'s own rule, by a *steward* record, by a person's
  answer to a framed decision, or by a person alone
  ([the classes](design/need-classes.md)).
- **Advisory check** — a CI configuration for a check whose failure a repair
  pass cannot fix by itself, such as a scanner's quality gate. When every
  failing check is advisory and `reviewer-posture` is a configured
  person-decision class, the drive stops for that decision rather than
  spending repair passes (`ci.advisory_checks`). Not the same as an *advisory
  gate*, which never blocks
  ([the implementation plan](design/need-classes.md#ci-repair-spent-or-a-ci-verdict-misread)).
- **Rescue branch** — a local branch, `jig-rescue/<tree>-<time>`, that the
  *dispatcher* keeps a worktree's unpushed commits on before it detaches
  that worktree, so freeing a held checkout loses no work. The dispatcher
  never pushes it and `jig gc` never collects it; the launch's receipt names it, and, for a launch on a
  pull request, so does a comment on it, unless the forge refuses the comment. Only a host that turns on `rescue_unpushed` gets one
  ([the machine file](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- <a id="act-of-a-need"></a>**Act (of a need)** — the one thing a person does to settle something
  that waits on them, from a closed list: Merge, Decide, Authorize, Reply,
  Do or Investigate. Each need on the *dispatch board* opens with its act,
  derived from its park's class, then the ask and the recommended option
  with what it changes and costs
  ([a need's act](plugin/README.md#the-dispatcher)).
- **Kickoff** — the first prompt an agent is given in a new workspace,
  usually the pickup skill and the issue key. The
  [Herdr workspace tool](tools/herdr/README.md) sends it once per piece of
  work: a retried or repeated launch never sends it to an agent that already
  has it.
- **Worktree hooks** — the commands a repository runs when one of its
  worktrees is created (set it up) and before one is removed (nudge a
  reflection, keep unsent findings): *M12*'s lifecycle. In Herdr they are the
  executables `.config/worktree-hooks/create` and `remove`
  ([Herdr workspace tool](tools/herdr/README.md#the-worktree-hooks)).
- **Deep link** — a web-style address (`<app>://…`) that opens a desktop
  app at a given place; the launcher's Conductor provider uses one to open a
  workspace with the prompt and the repository already filled in.
- **Test shard** — one slice of a test suite's files, run as its own CI job
  so a long suite finishes in a fraction of the time on parallel machines.
- **Validation plan** — the checks a change must pass, worked out from the files
  it touches: local checks, verification checks, whether a *remote test box* is
  needed, and which review skills to run. A repository supplies it as a command
  that reads changed files on stdin and prints JSON
  (`drive.validation_plan_command`); without one the plan is the gate command
  alone ([drive-pr](plugin/skills/drive-pr/README.md)). The
  [change-areas](plugin/skills/change-areas/README.md) skill prints one from
  the *change-area catalog*.
- <a id="targeted-local-checks"></a>**Targeted local checks** — a reduced
  selection of a repository's checks, run locally from what a change touches
  and leaving the remaining verification to CI. A repository implements the
  practice in its gate command. Jig's own gate command runs the fast checks,
  the change-scoped audit, the changed-file ratchet, the package gate when
  packages or the package toolchain changed, and reach-selected test files.
  It takes them only when the run is automatic and `gates.dispatch_fast` is
  true: in a session its dispatcher starts, in a pass of a drive a dispatched
  session armed with or without its own opt-in, or in a pass of a drive whose
  arm opted in, or where a person set `JIG_TARGETED_CHECKS=1`, never in CI, and never when the run names `--full`, `--fast`
  or a part ([configuration](plugin/CONFIGURATION.md#gates)).
- **Remote test box (Testbox)** — a disposable machine, warmed for one run, that
  re-runs a repository's heavy test and build checks away from the laptop. A
  *validation plan* says when one is required; Jig's drive uses each box
  once, because a reused box can sync stale state
  ([drive-pr](plugin/skills/drive-pr/SKILL.md)).
- **Lockfile** — the file a package manager writes to pin the exact version of
  every dependency. When a merge conflicts in one, Jig's conflict tooling
  regenerates it from the manifests instead of merging it by hand, and the CI
  fixer reinstalls from it ([resolve-conflicts](plugin/skills/resolve-conflicts/SKILL.md)).
- **Frozen install** — a dependency installation that uses the versions pinned
  in its lockfile and refuses inputs that would require rewriting that file.
- **CISO (chief information security officer)** — the head of information
  security in an organization: the person who decides which systems and data
  a tool may reach, and who answers for that decision.
- **WCAG (Web Content Accessibility Guidelines)** — the W3C's standard for
  making web pages usable by people with disabilities. Its levels A, AA and
  AAA are increasingly strict.
- **CSS (Cascading Style Sheets)** — the language a web page's look is
  written in: layout, colors, type, and animation, kept apart from the
  page's content.
- **GLB** — the binary form of glTF, the standard file format for
  three-dimensional models on the web: one file holding a model's parts,
  their placement, their materials and its animations, which a browser can
  load and draw ([the jig's model](website/models/doweling-jig/README.md)).
- **WebGL** — the browser's drawing interface for three-dimensional
  graphics, which a page reaches through JavaScript.
- **SVG (scalable vector graphics)** — an image format made of shapes and
  lines described in text, which a browser draws at any size without losing
  sharpness and which a program can write. The line figure's candidates are
  SVG files written by a script from one description
  ([intro figure pass 2](design/prototypes/intro-figure-pass-2/README.md)).
- **UV map** — the flat layout a three-dimensional model's surface is
  unfolded onto, giving every point on it two coordinates (called U and V)
  so that a pattern or an image can be drawn across the surface; the model
  of the doweling jig carries one for its grain and hatching
  ([the jig's model](website/models/doweling-jig/README.md)).
- **Implementation guidance** — the skills and notes a kind of change brings
  to whichever agent implements it, chosen by the issue's labels, the paths
  the change touches and the change areas it reaches, and handed to the
  agent with the work. It adds to the review gates and never replaces one
  ([do-item](plugin/skills/do-item/SKILL.md)).
- **Intent chain** — the short statement of why a piece of work exists: the
  epic's intent, the issue's scope and its acceptance criteria. `do-item`
  writes it to a snapshot file and *Refocus* puts it back in front of an agent
  ([do-item](plugin/skills/do-item/SKILL.md)).
- **Refocus** — putting a piece of work's *intent chain* (why it exists: the
  epic's intent, the issue's scope and acceptance criteria) back in front of an
  agent after its context is compacted, and at the start of each review round,
  so a long session does not drift from the goal it started with.
- **Verification fit** — an agent's recorded verdict on whether the checks a
  review round was required to run matched the risk of the change: too strict,
  proportionate, or too lenient. The verdicts are evidence for tuning which
  checks a change must run; they never change a round's checks by themselves.
- **Fractal metrics** — the delivery process's scoreboard across many pull
  requests: review rounds, follow-up issues and escaped defects, each compared
  with a recorded baseline.
- **REST (Representational State Transfer)** — a convention for reading and
  changing service resources through ordinary web requests.
- **GraphQL** — a query language for web APIs in which the caller names exactly
  the fields it wants. GitHub exposes review threads and merge state through it,
  and its quota is a separate, easily exhausted budget from *REST*.
- **ETag** — a version tag a web service returns with a resource. Sending it back
  on the next request lets the service answer "not modified" at no quota cost,
  which is how Jig's polling loops watch an idle pull request cheaply
  ([conditional reads](packages/harness/src/skills/drive-pr/lib/gh-conditional.ts)).
- **Observed read** — a drive pass's read of a pull-request resource that only
  informs what the pass reports, as opposed to a read that authorizes a write,
  which always asks the service afresh. Within one evaluation every part of the
  pass that asks for the resource shares one reading; across evaluations each
  page is asked again with its *ETag*, and the page after the last one is asked
  too (the **tail probe**), so a page added at the end is not missed
  ([observed paged reads](packages/harness/src/shared/outbound/observed-pages.ts)).
- **NDJSON (newline-delimited JSON)** — structured JSON records written one per
  line, so a command can consume them as a stream.
- <a id="trace-span"></a>**Trace span** — a timed record of one operation, such as a command or a
  polling wait. A trace groups related spans, and each span identifies the
  parent operation that started it, including across child processes.
- **JSX** — an HTML-like markup syntax that some JavaScript and TypeScript
  files embed, compiled to ordinary function calls. A tool that reads source
  as text must handle it or say that it does not.
- **UUID (universally unique identifier)** — an identifier designed so independent
  callers are extremely unlikely to choose the same value. A version 4 UUID uses
  random bits. Jig persists one per Git clone and hashes it to keep that clone's
  drive state under a stable key when the checkout moves.

- **ASCII (American Standard Code for Information Interchange)** — the basic
  character set containing English letters, digits and common punctuation.
- **SHA (Secure Hash Algorithm)** — a family of content fingerprints; Git uses
  one to identify a commit, and Jig's tools use SHA-256 to record
  exactly which source a generated file was built from.
- **llms.txt** — a Markdown file at the root of a website that gives language
  models and coding agents a short index of the site's content, each entry a
  link to a page as Markdown, so they need not read the site's HTML. Jig's
  website derives its own from the same documents as its pages
  ([design/website.md](design/website.md)).
- **LOC (lines of code)** — the lines of a source file that are neither blank
  nor only a comment. The [code-stats](plugin/skills/code-stats/README.md)
  skill reports it beside all lines, comment lines and blank lines.
- **Shebang line** — the first line of a script, starting `#!`, that names
  the program to run it (`#!/usr/bin/env python3`). A file without an
  extension can be recognised by it.
- **Git attributes** — settings git keeps per path in `.gitattributes`
  files. The `linguist-vendored`, `linguist-generated`,
  `linguist-documentation` and `linguist-language` attributes, a convention
  of GitHub's language statistics, mark a file as another project's code, as
  generated, as documentation, or as written in a named language.
- **Test fixture** — data a test reads (an input file, a recorded response, a
  snapshot of expected output), as opposed to the test's own code.
- **Byte order mark** — a few invisible bytes at the very start of a text
  file that say how its characters are encoded: `EF BB BF` for UTF-8, and
  `FE FF` or `FF FE` for UTF-16 written with its high or its low byte first.
  A reader consumes the mark; it is not part of the text.
- **Internal subset** — the part of an XML document type declaration
  written between square brackets inside the document itself
  (`<!DOCTYPE project [ … ]>`), where the document can declare its own
  entities and element rules instead of only pointing at an outside file.
- **DDL (data definition language)** — the statements that define a
  database's structure (tables, columns, indexes), as opposed to the queries
  that read and change its data. Schema files and migrations hold it.
- **Database migration** — a file that changes a database's structure, or
  moves its data, from one version to the next; migrations are applied in
  order.
- **Workspace manifest** — the file that lists the packages or modules of a
  repository that holds several: `pnpm-workspace.yaml`, a `package.json`
  `workspaces` list, `go.work`, Cargo's `[workspace]`, Gradle's
  `settings.gradle`, uv's `[tool.uv.workspace]`.
- **Unclassified share** — the part of a repository, in files and in
  *LOC*, that the code-stats skill could not place: files no kind rule
  matched, or no area rule matched, so they fell to the default area. A large
  share means the repository's `code_stats` configuration needs work.
- **Test-to-code ratio** — the *LOC* of a repository's tests divided by the
  LOC of its code, both counted in the code-stats skill's default area, the
  product the repository ships. A ratio of 1 means as many lines of tests as
  lines of code.
- **Code-stats dimensions** — the values the code-stats skill gives every
  tracked file: its *area* (what the file is for: product code, tests,
  tooling, agent scaffolding, docs, build, database, ops), its *kind* (what
  the file is: code, test, docs, configuration, data, generated, fixture,
  asset, vendored), its language, and its *module* (the unit of the
  repository it belongs to, from the *workspace manifests*). Unrelated to
  the change-area catalog's areas.
- **Token anatomy** — a model request's tokens split by what each bills
  as: uncached input, input written to the prompt cache, input read back
  from it, output, and reasoning (thinking) tokens. On `main`'s release,
  `jig dispatch capacity`
  reports each stage's and account's tokens this way, so the cache's share
  and a reasoning model's cost can be seen
  ([capacity](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/skills/capacity/README.md)).
- <a id="prompt-cache-prefix"></a>**Prompt-cache prefix** — the leading part
  of an agent prompt that stays the same from call to call: the harness
  sends it, the model's prompt cache may hold it, and a later call that opens
  the same way can read it back instead of paying for it as uncached input
  again (*token anatomy* names those stages). Whether it does, and what each
  stage costs, depends on the provider, for example on a minimum length and
  on how long the cache keeps it. A value interpolated early in the document,
  before the static body, shortens what calls have in common: calls whose
  values differ share only what precedes them; a prompt therefore puts the
  values its calls
  differ by (invocation arguments, one reviewer's brief among several) at the
  end, after the text every call shares, which is also what lets parallel
  calls share one prefix. *Avoid*: KV-cache prefix (that names the store an
  implementation keeps, not the part of the prompt).
- <a id="lost-prompt-cache"></a>**Lost prompt cache** — a model call for which
  the provider no longer held most of what the same conversation had sent
  before, so that it is charged as new input again: the call came later than
  the provider keeps a prompt, or the *prompt-cache prefix* had changed. The
  protocol counts such calls as `cacheMisses`, and Health shows them by model.
- **Coupling ratio** — a window's total of a downstream stage (the
  dispatcher's re-arm, follow-up and takeover launches, or an external
  reviewer's reviews) divided by its total of pickups. It is a ratio of
  totals: no review or follow-up is traced to a pickup, and it does not
  show that one caused the other. The capacity simulator multiplies the measured tokens of those
  stages, and of the pickups, by the development multiplier, which keeps
  each ratio as measured.
- **Capacity snapshot** — the `capacity-snapshot/v1` report
  `jig dispatch capacity` prints on `main`'s release: a dispatch host's accounts, stages and
  models over a window, with their *token anatomy*, *coupling ratios* and
  waste findings, carrying counts and names only
  ([capacity](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/skills/capacity/README.md#the-report)).
- **Plan catalog** — the list of subscription and per-token plans the
  capacity simulator offers, each price and term with the vendor page it
  was read from and the day; a value the page did not state is unknown. A
  machine's own file replaces or adds plans and names each account's plan
  ([its fields](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#the-capacity-plan-catalog)).
- **Trap** (plan catalog) — an entry of the *plan catalog* that names a
  model and the plans on which running it has a cost a person may not
  expect, with the vendor pages that show it; the simulator shows it when
  the mix holds one of those plans and the report ran a matching model.
- **Review-usage export** — a SQLite file in the `jig-review-usage`
  schema Jig defines, which an external AI reviewer writes so its reviews'
  tokens, models and tiers join the capacity report as the `ai-review`
  stage ([its schema](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/skills/capacity/references/review-usage-schema.md)).
  Jig reads no reviewer's own database.
- **Classify command** — a command a repository supplies to the code-stats
  skill (`code_stats.classify_command`) when globs cannot describe its
  layout: it reads the tracked paths and prints, per file, the area, kind,
  language or module that overrides the skill's own classification.
- **Address** — the name of one *station* of the line on one piece of work,
  `station@owner/name#key` (`drive@jig-harness/jig#456`), derived from the
  records that station leaves and declared nowhere. It keys the station's
  thread: the request, the question, the answer and the outcome, each linked
  to the record it came from.

<a id="admission"></a>

- **Admission** — gc's claim on one worktree in the *launch guard record* while it
  makes its last checks and removes it; not the dispatcher's
  [*Antigravity admission*](#antigravity-admission) of a workload attempt.
  One not yet submitted for removal is released on every exit and judged
  abandoned when its owner is no longer alive; one submitted to Orca stays until the removal is known to have
  settled, since the owner dying or the call failing does not say whether
  Orca finished. It names the repository whose collection took it, the only
  one that settles it from Orca's list, and the *worktree incarnation* it was
  taken on, so a worktree made again at the path does not inherit it.
- **Temporal** — the platform's date and time API, which Jig's code uses
  instead of `Date`: an `Instant` is a moment, a `ZonedDateTime` a moment
  on a named calendar, a `PlainDate` a day, a `Duration` a length, all
  immutable. Jig's helpers write a moment as an ISO 8601 string in UTC to
  the millisecond
  ([ADR-0018](docs/adr/ADR-0018-time-is-temporal.md)).
<a id="creation-window"></a>
- **Creation window** — how long after an issue's creation a tracker's
  history leaves out a change made to it. An assignment made inside the
  window is never read by the dispatcher's assigner check, so the item is
  never started; Linear's is the issue's first three minutes, and GitHub
  Issues has none. A hand-off or a send waits until the window has passed
  before writing an assignment. See
  [file-issue § Hand it over](plugin/skills/file-issue/SKILL.md).

## External precondition

A fact outside the repository that delivery depends on, such as branch
protection or a workflow identity's permission to read a secret. Its registry
declares intended state; a scheduled read proves it under the consuming
identity. See [M10](modules/M10-environments-deploy/README.md#external-preconditions).

## Reconciler

A process that compares intended and observed state and maintains the
corresponding record. For external preconditions, it maintains one current
tracker issue while anything fails and closes it after recovery. For
scheduled failures, it opens, updates or closes the issue for each cause from
complete evidence, retaining progress so retries do not repeat changes. See
[M11](modules/M11-process-observability/README.md#one-current-issue-for-external-preconditions)
and [scheduled failures](modules/M11-process-observability/README.md#scheduled-failures-one-issue-per-cause).
