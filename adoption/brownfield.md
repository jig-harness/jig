# Brownfield adoption

To improve an existing project, start with an **audit**. It shows which
practices the repository already has and which to add first.

## Before the first audit

An audit scores one commit, so settle what would make that commit misleading
first. If the repository still uses the `groundwork` plugin (Jig's former
name), migrate it as
[moving from the `groundwork` plugin](../plugin/README.md#moving-from-the-groundwork-plugin)
says and commit the migration, then audit: the audit reads the configuration
the migration writes. The rest of the hygiene before a first audit:

- the Jig configuration (`.config/jig.yaml`) migrated and committed, so the
  audit's draft names a commit that holds it;
- `.context/` in `.gitignore` where the workspace tool keeps working files
  there, so they never show as changes;
- the dependencies installed, so the git hooks the repository configures
  actually run in this checkout;
- the checkout on the integration branch and up to date with the remote, so
  the audit does not score a stale tree;
- a square repository icon (`favicon.svg` and a square PNG twin at the root
  or under `public/`), so multi-repository workspaces, exposed favicons and
  Jig's dispatch dashboard and hub tell the repository apart from siblings
  under the same organisation; each tool discovers its own conventional
  paths, and where a tool looks elsewhere it takes its own configuration —
  of Jig's tools, the dispatcher and hub also read a `repository.icon`
  override in `.config/jig.yaml` when the mark already lives elsewhere
  ([M12](../modules/M12-parallel-agent-ergonomics/README.md)).

## The ladder

1. **Audit.** Run [`/jig:audit`](../plugin/skills/audit/README.md) in the
   repository. You get a score for each module, the places where documents and
   code disagree, and recommendations in order, worded for the tools you
   already use. The audit also writes a record for the next audit to compare
   with.
2. **Fix drift first.** An instruction file or document that is out of date
   misleads every agent session that reads it. These fixes are small and help
   from the next session on.
3. **Adopt modules in the report's order, one maturity level at a time.** A
   module counts as adopted when it reaches Lite; raise it later. When the
   report gives no other order, begin with **M1**, whose gates check
   everything that follows. Then take **M2** (generated files stay current),
   **M0** (instructions for agents) and **M4** (documents). Leave M3, M8 and
   M11 until these work.
4. **Write a rule down before you automate it.** If the team already follows a
   practice without having written it down, write the document first. Move the
   rule up the enforcement ladder, to a hook and then to CI, once you have seen
   that it helps. Build no gate for a rule nobody has agreed to.
5. **Audit again** from time to time, and after each round of adoption. The new
   report says what was fixed, what is still open and what got worse.

## Constraints that make brownfield different

- **Meet the stack where it is** (principle 1): recommendations must land in
  the existing toolchain; a practice that requires a tool migration is a last
  resort, and flexibility across trackers/hook-managers/CI providers is the
  point.
- **Baselines before blocking**: new gates start advisory on a brownfield
  codebase (existing violations grandfathered or burned down first), with a
  promotion condition attached — advisory-forever is drift (principle 4).
- **One concern per change**: adopt via small PRs scoped to one module's next
  maturity level. Nobody can review a pull request that changes the whole
  process at once.

## Grandfathering a coverage gate

A pass/fail coverage check ("every file/workspace must map to something") is
right for greenfield and unreachable for brownfield on day one. The honest
pattern has these properties:

1. A named, in-code exception set that **new entries may never be added to**
   — it exists to grandfather what predates the gate, not to accumulate new
   debt. Stating this as policy is not enough: the set is an ordinary
   in-code list, so a PR adding a newly-uncovered item can add it to the same
   list and keep the gate green. Enforce it mechanically — diff the set
   against its value on the base branch and fail the check if the diff
   contains any addition; removals always pass. The comparison side must
   come from the trusted base (the base branch's copy of the set or of a
   frozen baseline file, never the PR's own copy, which the PR can edit in
   step), and the comparison script stays under required review ownership.
2. Suppression applies **only** to the "uncovered" finding class. A path
   moving from fully-uncovered to partially-covered is a fresh fact, not
   noise — it still reports, so the backlog reflects the gate's real
   progress instead of a single frozen count.
3. A companion set pinning any *partial* coverage by **exact glob and a real
   on-disk path**, so neither deleting the pinning declaration nor deleting
   the files it names passes silently: the glob must still resolve to its
   path, and the pin set is diffed against the base branch so a removed pin
   fails unless its path is now fully covered or gone from the tree.

Its failure mode is worth stating plainly: an exception set that only routes
findings to a closed tracking issue has no owner, and a closed issue looks
resolved on every dashboard that matters — the set becomes permanent by
default. An exception set needs a **live**, currently-open owner, or it stops
being a grandfather clause and becomes a permanent carve-out nobody chose.

See [M3](../modules/M3-change-area-catalog/reference/catalog/README.md#grandfathering-catalog-coverage)
for the concrete two-set mechanism applied to change-area workspace coverage.
