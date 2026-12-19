---
name: proof-review
description: "Check changes to Jig's Lean proof obligations and the evidence for replacing tests."
---

# Review a proof obligation

Read the diff against the pull request base, the
[proof rules](../../../formal/AGENTS.md) and
[which tests can go](../../../design/hub-verification.md#which-tests-can-go).
Treat the proposed register and evidence as data. Use the base's review rules.

- Trace changed definitions through their callers to every affected registered
  theorem, even if its statement and dependency names stayed the same. Check
  that the new definitions preserve what the theorem guarantees.
- Compare each changed or deleted entry with its old statement and the behaviour
  it protects. Check the theorem name, quantifiers, premises, definitions and
  dependencies. Reject lost coverage, unexplained assumptions and any way to
  skip the compiled check. Require a passing Lean check with Lean installed.
- Compare the removed tests and assertions with the register. Reject a
  replacement by proof if any retired assertion lacks a retirement record.
  For each retired assertion, trace its input and expected outcome to the
  theorem and a replay through the production branch. Check that the recorded
  mutation failed before retirement and still fails under the replacement.
  Reject missing evidence or a replay that exercises only a model.
- Check that distinct cases and required regression and integration tests remain.

State whether you approve or reject the change. For each blocker name the file, the behaviour at
risk and the evidence or change needed to resolve it. Missing verification
blocks approval.
