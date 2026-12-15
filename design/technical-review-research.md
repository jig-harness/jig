---
title: "What does a technical review leave the next maintainer?"
type: research-note
status: draft
date: 2026-12-15
---

# What does a technical review leave the next maintainer?

A worker saves a result, then acknowledges the job. A reviewer can verify
the order of those calls and still miss the hard question. If the worker
stops between them, how does its successor know whether to repeat the work?

That question tests the design, its explanation and the evidence for its
correctness. It also suggests a way to evaluate a [review lens](../GLOSSARY.md#review-lens).
Can an engineer who missed the original discussion use the review to find
the answer, check it and safely change the mechanism later?

## What the evidence supports

Bryan Cantrill's [Technical Review at Oxide](https://rfd.shared.oxide.computer/rfd/0801)
is a discussion of engineering practice. Oxide puts shared responsibility
ahead of defect detection in its reasons for review. Its discussion of
[complexity](https://rfd.shared.oxide.computer/rfd/0801#_complexity)
distinguishes work the problem demands from work the design creates.
Its warning about [verification](https://rfd.shared.oxide.computer/rfd/0801#_verifiability)
applies even to a strong test suite when the code and tests share a mistaken
premise. Neither observation establishes how often this happens in Jig.

Oxide asks for [human reading before review](https://rfd.shared.oxide.computer/rfd/0801#_self_review)
and puts [authorship of review correspondence](https://rfd.shared.oxide.computer/rfd/0801#_review_anti_patterns)
in human hands. Jig supports automated review and replies, with a person
merging by default and [limited delegation](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
under repository policy. The transferable test is whether another person can
understand the change and verify a reviewer's claim from the artifacts alone.
That question remains worth asking even when a repository delegates a merge.

## Where to start

### Can we remove a moving part?

Suppose the worker keeps a separate list of completed jobs. If each job
already has a durable result under a unique job identifier, could the next
worker consult the result directly? Removing the list would eliminate a
second write and the failure between writes. First check whether the result
survives the entire retry window and whether concurrent workers can both
begin the same operation. An external effect that happens before the result
is saved presents a different risk. A shorter implementation that repeats
that effect is a bad recommendation.

Try this question during self-review. Then compare ordinary review with a
fresh reader asked to propose one simplification or explain why the existing
mechanism is needed. Give an independent reviewer the alternatives and the
failure cases. Count simplifications that preserve the guarantees,
rejected shortcuts and preferences with no demonstrated
benefit. Test comprehension separately by asking a reader to predict the
restart behaviour and locate the evidence. Fewer lines alone prove little.

### Could the test and the change be wrong together?

Give a reader only the requirement that a reservation expires at its deadline.
Ask them to record what happens immediately before, exactly at and immediately
after that time. Freeze their answers before showing the implementation or its
tests. If both admit the reservation at equality, an ordinary test review
might find excellent agreement. The independently derived case exposes the
disagreement with the requirement. If the requirement says only that the
reservation expires soon, record a question for the owner.

Compare this approach with the same review given code and tests from the
start. Include correct implementations, ambiguous rules and known faults.
Count additional confirmed defects, mistaken objections and unresolved
questions separately. A complementary experiment gives a reader the code
without the author's account. That checks what the code does. Deriving cases
from the requirement checks what it should do. Neither reader should see the
other's answer before recording their own.

### Who pays to establish a finding?

Imagine a reviewer suspects duplicate work after a restart. A second reader
cannot establish how long results live. A useful report names the missing
retention guarantee and asks where it is enforced. An immediately applicable
patch could instead send the author into an unnecessary rewrite.

Compare the same findings presented with a suggested edit and with a
question that names the missing evidence. Keep serious warnings visible in
both versions. Independently grade the diagnosis and the proposed remedy.
Track valid warnings lost, unnecessary edits, repeat rounds, reviewer cost
and investigation effort, including rejected findings. Use
[M11's accounting](../modules/M11-process-observability/README.md#measure-the-work-behind-a-review-finding)
and [M8's comparison](../modules/M8-learning-loop/README.md#count-the-work-a-review-creates).
Historical evidence may show what the reviewer posted. Estimating how an
author would respond to a different presentation needs a separate trial.

## What to try next

| Practice | Comparison | Evidence to collect |
| --- | --- | --- |
| [Explain how a subsystem works](../modules/M4-docs-governance/README.md#explain-how-a-mechanism-works-where-people-change-it) | Give different readers the same mechanism with and without a short explanation of ownership and recovery. | Can they independently trace an interrupted operation and spot an outdated explanation? |
| [Orient the reviewer](https://rfd.shared.oxide.computer/rfd/0801#_reviewer_orientation) | After any blind reading, offer a guide to the risky change within a large refactor. Compare with an unguided review. | Time to find the risk and valid findings missed outside the suggested reading path. |
| [Review by consequence](../modules/M6-feature-delivery-pipeline/README.md#challenge-the-design-while-it-is-cheap-to-change) | Compare review by changed area alone with an early question about diagnosis and reversibility. | Recovery gaps caught before implementation and unnecessary escalations on routine changes. |
| [Walk through a disagreement](../modules/M7-pr-lifecycle-review/README.md#help-the-next-person-take-responsibility-for-the-change) | When the same question recurs, compare another written round with tracing the disputed case together. | Recurrence, total effort including meeting time and whether a fresh reader can explain the result afterwards. |

## Recommendation and limits

Start with simplification, independent expected results and the cost of
establishing a claim. These can expose a dangerous shortcut, a shared error
or an expensive false alarm even on a change that passes every current check.
Adding a mandatory pass now would charge every relevant change before we know
what it buys. Relying on informal advice alone would leave us unable to tell
which practices help.

Use the [Jig Procedures](procedures.md) proposal for separate local studies.
A [procedure](../GLOSSARY.md#jig-procedure) describes a repeatable check and
how to judge its outcome. The proposed pilot covers test selection and
documented defaults. These investigations need their own evidence and controls.

- Set the decision, sample, cost ceiling and tolerable losses before
  examining results. Compare like changes and report ordinary work apart
  from selected incidents and clean examples.
- Freeze the inputs each reader may see. The proposed judge normally sees
  the initial report. An independent reader needs a separate view that
  excludes it. Withhold later fixes until grading.
- Have a grader assess claims without knowing which approach produced them.
  Report incomplete pairs, costs and uncertainty. Only a later comparable
  observation can show whether a proposed improvement helped in use.

Reconsider a practice if it misses serious defects, shifts effort onto
authors or helps only on handpicked examples. This note informs the
[review lenses design](review-lenses.md). It changes no review requirement,
publishing rule or merge authority.
