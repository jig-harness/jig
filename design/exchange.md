# Jig Exchange

**What problem this solves.** A team that has figured out why small
changes run its whole test suite can share the check. Another team needs
to find it, see which assumptions it makes and try it without giving its
author access to the repository. Today the teams have to find each other
and work that out themselves.

[Jig Exchange](../GLOSSARY.md#jig-exchange) would be a free,
community-curated directory of extensions.
Authors keep their tools in their own repositories. Anyone could contribute
an example that the check missed, reproduce an evaluation or request a
tool without taking on its maintenance.

This proposal belongs to [Later in the plan](plan.md#later). The first
[Jig Procedures](procedures.md) pilot would exercise discovery **locally**
on a pinned example. A directory, submissions and publication remain
separate decisions. Jig already [welcomes compatible tools maintained
elsewhere](../CONTRIBUTING.md#outside-contributions).

## How it works

### From a problem to a trial

Suppose a maintainer searches for “full test suite”. The proposed
directory on the [Jig website](website.md) would let the maintainer
filter by task, extension kind, compatible interface, requested access
and available evaluation evidence. A result would open a page like this
illustrative preview.

> **Find unnecessary full test runs**
>
> Community procedure · Testing · `ci/efficiency`
>
> Looks for changes that select every test because no area owns them.
> A deliberate whole-suite run is a useful counterexample.
>
> **Requires** a historical snapshot and procedure interface version 1.
>
> **Returns** a local report. Optional judgment uses the host's
> investigator profile. Model cost is unknown.
>
> **Evidence** A worked example is available. Independent reproduction
> is pending. Savings have not been measured.

The page would also identify the author, support route, source and exact
commit, last check date and any limitations. The reader can inspect the
check, prompt, example and evaluation method before deciding to try it.
Search should show a way to request a missing extension when nothing
matches. Use a stable alphabetical order within equally relevant results.

The reader takes the **source coordinates** to a repository they control.
For example, the team can give the catalog the local alias `engineering`
and use `engineering/ci/efficiency`. They choose the revision, supply typed
`with` values and set only permitted `overrides`. The [procedure
resolver](procedures.md) shows the resulting settings, required access and
any missing capabilities before a run. A borrowed procedure receives no
permissions from its publisher or from a directory entry.

### What the pilot has to prove

An author can add this optional block to the proposed procedure definition.
The example belongs to a local test fixture. It makes no claim about a
working repository.

```yaml
discovery:
  version: 1
  title: Find unnecessary full test runs
  summary: Identify changes that would select every test because no area owns them.
  topics: [testing]
  docs: README.md
  example: examples/report.md
```

The resolver reads the block as data. Version 1 requires a plain-text
title and summary, distinct topic names and a documentation path. An
example is optional. Reject duplicate keys, unknown fields, unsupported
versions and oversized or deeply nested input under the procedure parser's
limits. Paths refer to regular files inside the pinned package. Reject
absolute paths, links, traversal and missing files. Treat even the text
of a valid entry as untrusted. Keep it out of prompts and command lines.

The pilot builds a **local preview** from a validated package without
running its code, contacting its publisher or invoking a model. The same
reader must support a definition with no discovery block. A malformed
block fails validation with the field and source location. No discovery
field can change the checks, enable execution or override the policy.

| What the reader sees | Authoritative source |
| --- | --- |
| Name and source | For a pinned bundle: extension kind, canonical source repository, qualified name and full immutable commit. For an inline definition: its trusted study source and content digest. An alias has meaning only within the consumer. |
| Purpose and examples | Author's discovery block, explicitly labelled as descriptive material. |
| Compatibility and requirements | Procedure definition including `requires.procedure_api`, declared inputs, check, agent profile, access, budget and output kinds. Display requested capabilities separately from any local decision to grant them. |
| Evidence and cost | Dated evaluation for that revision and configuration. Missing measurements stay unknown. A sample report alone establishes no result. |
| Maintenance and review | Directory records when available. In a private preview these can be absent. |

Use the Procedures pilot's pinned catalog fixture to compare the preview
with the resolved definition. Include a misleading summary claiming a
privilege the definition lacks. Only the derived access list appears in
the permissions section. Change a topic and verify that the source digest
reflects the edit while the executable settings stay the same. Exercise
the inline case without discovery metadata and an invalid example path.
Verify zero calls to outside systems and zero executions of a test check
that would leave a marker if run.

The pilot ends there. It writes no directory entry and sends no local
report, usage data or evaluation result anywhere.

### Public discovery and private adoption

A catalog supplies definitions. A directory helps people find them. A
team can maintain its own catalog with private procedures and reviewed
pins from public sources, using the same definitions without listing
anything publicly. Hosts can restrict sources to approved local bundles.
Search of private material stays local, including search terms and
whether a team uses a particular extension.

The public page shows the publisher's requirements. A consumer's local
preview can additionally show the effect of overrides and host policy.
Keep local values, filenames, account names and grants out of the public
view. A local policy may exclude a source or revision even if the public
directory still lists it. Host approval remains necessary for each new
connector and output destination.

Updates are proposals. Compare the old and new pins, changed checks
and instructions, parameter compatibility, requested capabilities and
destinations. An incompatible override needs a consumer decision. Existing
instances keep their pin until the consumer accepts an update. Reverting
uses the earlier exact bundle subject to current host policy. A missing
or unverifiable bundle leaves the run incomplete. A directory outage
cannot block replay with locally verified inputs.

### Contributing and maintaining listings

Start with requests in [Discussions](https://github.com/jig-harness/jig/discussions).
Describe a recurring problem, a useful result and a case that should
produce no finding. Maintainers can connect people with an existing
extension. Authors can link a proposal before committing to build it.
Keep organization-specific evidence private.

If a public trial is approved, use a small reviewed index of metadata.
A proposed `entries/<id>.yaml` in the approved index would hold the
public source coordinates, kind, responsible maintainer, support and
licence links, a verified description of the pinned requirements, and
references to public evaluation records. Give each entry a stable ID.
Reject a duplicate identity under another spelling or alias. The index
reviewer controls maintenance status, review dates and attribution.

1. **Submit.** The author proposes a listing by pull request with a
   working example, evidence of actual use and permission to share the
   submitted material. Support and fixes belong in the author's repository.
2. **Check.** Validate fields and compare the description with the exact
   pinned manifest using the pilot reader. Check that the submitter
   controls the named source, for example through a matching declaration
   on the source's trusted branch. Flag misleading names, lookalikes,
   missing support routes and changes of ownership for human review.
3. **Review.** An independent curator who did not author, submit or operate
   the extension examines suitability, documented limitations, requested
   access and evidence. Record what was checked, by whom, on which revision
   and when, including any disclosed conflict. A contract check establishes
   compatibility with the tested interface. Code safety and effectiveness
   require their own evidence. If an independent curator is unavailable,
   label the listing as curator-authored rather than presenting it as
   independently curated. The [maintainer](../GOVERNANCE.md) decides
   inclusion.
4. **Update.** A new revision goes through the same checks. Keep prior
   results attached to their original revision. A source transfer
   requires renewed ownership verification before accepting updates.

An index check never runs submitted scripts, builds a package, installs
dependencies or fetches arbitrary links. Compare with verified local
material first. Any later source reads must use the approved repository
transport with bounded, cached requests under
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md). Missing
or incomplete evidence blocks a new listing or update. A failed refresh
of an existing entry records its last successful check and the reason
freshness is unknown.

Generate pages and search data from reviewed, public fields alone.
Render plain text, escape markup, allow only validated public HTTPS
links and omit embedded third-party content. The site build consumes a
fixed index revision offline. Register generated artifacts and their
freshness checks under [Jig's derived file rules](../CONTRIBUTING.md#derived-files).
Neither the website nor the index becomes a runtime dependency of the
[distributed plugin](distribution.md).

### Evidence people can challenge

An author can publish a reproducible exercise using synthetic or openly
shareable cases. A separate contributor can submit a reproduction,
including a disagreement or a failing counterexample. Credit both
contributors. Link each result to the tested source revision, hashes of
the effective definition and host profile, fixture revision, method,
model if used, date, case counts,
exclusions and observed cost with units. Include false alarms and
inconclusive cases. Explain when estimates depend on local prices.

Show **author evaluated** and **independently reproduced** separately.
Require an independent run with a disclosed method and matching scope
for the latter. Preserve conflicting reports side by side. A new pin
starts without these claims. For the test selection example, replay can
show that a check found missing ownership. To claim cheaper continuous
integration, require [comparable measurements with the required tests
preserved](../modules/M13-pipeline-economy/README.md).

Only separately reviewed, explicitly volunteered public evidence may
enter the index. Never derive a submission automatically from the pilot
store. Logs, repository identifiers from private runs, private links,
prompts containing private data and raw findings stay with the consumer.

### Withdrawal and disputes

Every listing has a next review date set by its curator. After that date,
mark it overdue and hide it from default results until renewed. Label
deprecated entries with the author's migration advice. Accept corrections
through the index review process. Keep a reason and a route to appeal a
decision without publishing sensitive details.

For suspected abuse, impersonation or a compromised source, allow a
maintainer to withdraw the listing promptly. Remove adoption links and
search results, invalidate published copies and retain a minimal warning
at the stable entry address when safe. Direct sensitive reports about
Jig through [private reporting](../SECURITY.md) and extension defects
to the extension's maintainer. A directory withdrawal cannot revoke
offline copies. A host operator can deny the affected source or pin locally.

### Other extension kinds

Start with procedures. Admit another kind only when there is a way to
describe its compatibility, validate an example and explain its authority
to a reader.

| Candidate | What the entry should demonstrate |
| --- | --- |
| [Review lens](review-lenses.md) | A change that should trigger the lens, a close counterexample and the evidence expected for a finding. Review policy stays local. |
| [Check or generator](../plugin/EXTENDING.md) | The command contract, example input, output, failure behavior and all effects of running it. Ordinary repository commands may run with the user's credentials. |
| Evaluation cases | The behavior tested, permitted use, grading rule and a way to separate cases from hidden answers. |
| Collections | An author's selection of individually pinned entries with a rationale. Readers inspect and adopt each member independently. |

An entry cannot make an adapter part of Jig. Integrations running inside
the plugin still follow the [extension contribution path](../plugin/EXTENDING.md#contributing-an-extension).

## Build order

- **Local preview.** Include discovery validation and offline preview
  tests in the Procedures resolver pull request. Confirm that the pilot
  can run without a directory.
- **Index experiment.** Only after demonstrated demand and a maintainer
  willing to curate, test the proposed entry format, submission guidance
  and ownership, refresh and withdrawal checks against local examples.
  A person must settle hosting, visibility, licensing and any required
  origin-reference decisions before accepting external material.
- **Directory preview.** Follow the [browser design process](README.md#stages)
  before adding search and detail pages to a private site preview. Test
  discovery, keyboard navigation, empty results, stale entries and safe
  rendering of hostile descriptions. Hide evidence filters and badges
  until the site can verify the records below. Publication needs separate
  approval.
- **Evaluation contributions.** Add version-specific reproduction and
  dispute records with tests for mismatched pins, settings, profiles
  and redaction before enabling evidence filters or badges. Consider
  other kinds only after reviewing the trial. This row needs an
  independent review, or a recorded disposition, before the work it
  touches is cleared.

For any approved trial, agree on a review date and a maintenance time
budget before starting. Count distinct requests matched to working tools,
voluntary reports of independent reuse, reproduced results, outstanding
corrections and curator time over that interval. Record how each was
counted. Expand only if others can adopt and challenge results within
that budget. If contributions stall or reports go unhandled, pause intake
and keep the existing contribution route. No installation telemetry is
needed.

## Left out

Payments, sponsored placement and popularity rankings would distract
from the evidence a reader needs. Automatic installation, centralized
execution and remote changes to a team's pins or permissions would give
discovery authority over working repositories. This proposal includes none
of those features.

## Considered: publishing over atproto

[atproto](https://atproto.com/), the protocol behind Bluesky, stores each
account's public records in a signed repository under a portable identity
with a domain handle. Signatures cover
[repository commits](https://atproto.com/specs/repository), so anyone can
check the current commit against the account's identity document. After a
key changes, checking older commits is not certain. That suits evaluations
from independent contributors, including ones that disagree.

As of 2026-12-28 the directory does not use it. A reviewed index in a
repository needs no atproto accounts, host servers, record schemas or
indexing service. Its [standardization](https://atproto.com/blog/atproto-roadmap-2027)
has only a first draft proposed for adoption.

Under [the plan](plan.md#later), public discovery depends on demonstrated
demand, a curator and separate approval. Revisiting atproto would be its
own decision. Publishing there would stay optional: the curator reviews
listings, the maintainer decides inclusion, and the plugin never needs it
at runtime. Private evidence stays out: repository contents are public,
and withdrawal cannot recall copies others hold.

## Review

On 2026-12-15 an independent Codex reviewer (`fresh_critique`) examined
the design and build order at commit `eba985beb69b3a04bbbad188ae3ca3d2f60df064`.
