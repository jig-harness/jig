# HITL decision registry

> TEMPLATE — copy to your repo (e.g. `docs/development/hitl-decision-registry.md`)
> and prune to the decisions your project actually makes. This is the single
> list of decision classes that stay **human-in-the-loop
> ([HITL](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md))** by
> default, any narrow delegation a repository approves, and *why*. It exists
> so an autonomous run knows exactly where to stop, instead of that boundary
> living scattered across skill bodies, draft-PR rules, and habit. Shared with
> [M0](https://github.com/jig-harness/jig/tree/main/modules/M0-instruction-architecture)
> (instruction architecture) and referenced by
> [M7](https://github.com/jig-harness/jig/tree/main/modules/M7-pr-lifecycle-review) (PR lifecycle).

## How this registry is enforced

Two mechanisms back it, so it is more than prose:

- A **`hitl` label** on a pull request or its tracked work item revokes
  **delegated merge**. The issue→PR link is the forge's closing reference (a
  `Closes #123` / `Fixes #123` line, or a PR linked to the issue); the agent
  may do the work and open/update the PR, but a **person** must perform the
  merge. The repository's delegation mechanism must enforce that veto on both
  the pull request and the linked item. Branch protection applies independently
  to either merge path.
- The **decision points below** are wired into the relevant gate or skill (a
  merge uses a person unless the protected delegation policy admits the exact
  reviewed and checked head; a dark-dial flip requires a recorded approval).

Convention-only entries are marked so — a tracked state, not a resting place.

## The registry

Each row's class is the name an autonomous run parks under (Jig's review
drive reads them from the `autonomy.park_classes` list in its configuration,
not from this table); rename or add a class with its row and in that list, or
the drive refuses a park under it.

Each row's **Act** is what the person does when a run parks under the class,
one of a closed list: **Merge**, **Decide** (choose among the framed options),
**Authorize** (allow what only a person may), **Reply** (answer a person's
thread), **Do** (perform steps outside the line) or **Investigate**. A
dashboard groups what waits on a person by it, so a reader sees what each
item asks of them before reading it. Jig's dashboard and `jig ask` know the
acts of the classes below; a class of your own reads Decide there until Jig
reads this column.

A framed decision whose act is **Authorize** includes refusal as an option
of its own, such as **Keep it off** or **Do not release**. A person can then
name that option in a
[structured answer](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).

| Class | Act | Decision class | Why it stays human by default | Trigger / where it bites |
|-------|-----|----------------|-------------------------------|--------------------------|
| `ready` | Authorize | Mark a PR **Ready** for review | Signals "worth a human's time"; only the author can judge readiness. A repository may delegate it to an unattended review driver, which marks Ready after the review round, or at the convergence, the repository declares; record that choice here | Draft→Ready transition |
| `merge` | Merge | **Merge** a PR | The irreversible act; the point accountability attaches to | Merge button. A repository may record a narrow delegation to a dedicated identity under a protected policy, bound to the exact reviewed and checked head. Every PR outside that class, and every `hitl`-labelled PR, stays with a person |
| `release` | Authorize | **Release / promote to production** | Blast radius; needs a human owning the go/no-go | Deploy-promotion step (see [M10](https://github.com/jig-harness/jig/tree/main/modules/M10-environments-deploy)) |
| `scope` | Decide | **Expand a PR's scope** | Silent scope creep hides risk and defeats review | Resolve-comments loop, when a fix reaches outside stated scope |
| `human-thread` | Reply | **Overrule a human review thread** | An agent may not reject a person's concern on its own judgment, nor undo what the person settled in a thread through a fix for a later finding | Resolve-comments loop, human-authored threads, open or resolved |
| `reviewer-posture` | Authorize | **Promote an automated reviewer to blocking** | Giving a bot veto power is a policy change, gated on measured precision | Review-config `posture: comment → blocking` (see [M8](https://github.com/jig-harness/jig/tree/main/modules/M8-learning-loop)) |
| `next-item` | Decide | **Pick the next item** from the computed ranking | The ranking is a proposal computed from the tracker; choosing what to work next spends the team's attention and sets its direction, and an agent that picks its own next work also decides what nobody looks at | The post-merge stage's next-step pick ([`PR-LIFECYCLE.md`](https://github.com/jig-harness/jig/blob/main/modules/M7-pr-lifecycle-review/templates/PR-LIFECYCLE.md), step 6) |
| `reopen-or-waive` | Decide | **Reopen on a rejecting verdict, or waive a missing acceptance review** | A reopened item re-spends review effort; a waiver stands in for a review nobody ran. Both are judgments about whether the designed scope was delivered, and the pass that found the gap cannot be the one to excuse it: the approver is someone other than whoever runs the post-merge pass or the epic-closing step that found the gap | The epic-closing step and the post-merge stage (see [M9](https://github.com/jig-harness/jig/tree/main/modules/M9-tasks-memory)); the tracker transition that reopens or closes |
| `dark-dial` | Authorize | **Flip a dark-by-default dial** | Enabling something previously off changes behavior for everyone | Any feature/gate flag default change |
| `rules` | Authorize | **Change the meta-spec / scaffolding** | Changing the rules the agents follow is self-modifying; needs approval | Reflection → scaffolding change (see [M8](https://github.com/jig-harness/jig/tree/main/modules/M8-learning-loop)) |
| `destructive` | Authorize | **Destructive operations** | Data loss / history rewrite is unrecoverable | Force-push to shared branches, drops, history rewrites |
| `legal` | Authorize | **Legal / DPO sign-off** | Privacy, regulatory, and data-use decisions need accountable human approval | Privacy-impact, data-processing, or regulated-release checkpoint |
| `copy` | Authorize | **Customer-facing copy** | Public claims and user-visible behavior need human approval | Release notes, UI, docs, or support-copy publication |
| — | — | **Park an autonomous run** for a person | A run that stops for a person on anything else hands back a decision it could have taken, and one that stops without the decision framed hands over a rediscovery. A park is reserved for the classes this registry lists; every decision outside them is the run's to take and to record where a person can reverse it | The run's park step refuses a class not in this table, and one without a decision record: the question, each option with what it changes and costs, the recommendation, the class, the steps a person must perform, and what the run already did |

## Adding an entry

A new HITL entry is itself worth an [ADR](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) when it changes
what agents may do autonomously. State the decision class, the one-line *why*,
and the concrete trigger — an entry with no trigger is unenforceable and
becomes decoration.
