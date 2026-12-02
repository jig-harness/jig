---
release: minor
---

### Added

- The steward can propose `rerun-checks` for a converged pull request whose head now fails a check, naming the failed workflow run. The tick re-runs that run's failed jobs once (the forge also re-runs the jobs that depend on them), only when the run's commit is still the pull request's head and the forge shows the failure passes (each failed job passed on the base or another run of the head, or the CI-infrastructure classifier reads the failed log as the infrastructure's), and posts a fixed comment naming the run and how to reverse it. A host opts in by adding `rerun-checks` to `steward.remit`, under an `unattended` or `wide` autonomy ceiling; otherwise the proposal becomes a need for a person. See [the steward records chapter](../plugin/protocol/steward-records.md). **Consumer action:** none.
