### Added

- [M11](../modules/M11-process-observability/README.md#rework-across-runs-a-worked-example)
  has a worked example of finding rework that persists across runs, each of
  which stays inside its own limits: compare windows of delivery evidence
  against limits declared first, count shares of changes with their
  denominators and coverage, keep unfinished and unknown work in, compare
  like for like against the workload mix, warn only on a persistent change,
  and never read a missing signal as recovery. One finding has one origin and
  one owner, a linked repair is rechecked instead of counted, and a person
  decides to stop and to resume.
- [M12](../modules/M12-parallel-agent-ergonomics/README.md) connects its
  conflict analysis to that comparison: a hotspot says where conflicts
  gather, the comparison says whether they persist, and the recorded cause
  becomes the finding's origin.
- [M8](../modules/M8-learning-loop/README.md#a-cause-that-returns) says how a
  cause that returns is handled: an independent check of the finding, a
  person's approval of any change to rules, the same comparison as the
  recheck, and a reopened finding on a return.
- The glossary defines [recurring rework](../GLOSSARY.md#recurring-rework),
  [opposing edits](../GLOSSARY.md#opposing-edits) and
  [workload mix](../GLOSSARY.md#workload-mix). An experimental, read-only
  replay of a line's delivery evidence
  ([tools/recurring-rework/](../tools/recurring-rework/README.md)) runs the
  comparison; nothing collects the evidence yet, no pause is automatic and no
  maturity level asks for it.
