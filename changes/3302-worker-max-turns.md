---
release: minor
---

Workers can run under a soft turn budget that asks a slower worker to wrap up and report its findings before a harness turn cap ends the session.

### Added

- `jig worker run --max-turns <n>` and `workers.default_max_turns` / `workers.roles.<role>.max_turns` in `dispatch.yaml` and `dispatch.local.yaml` set a per-brief soft turn budget, overriding in the order flag, role, default. Claude Code receives the budget as `--max-turns`; the worker prompt states it after the brief asking the worker to wrap up and send its structured findings. Brief manifests and telemetry records carry `max_turns` and `hit_turn_cap`; a brief stopped by its turn cap is recorded as `status: timeout` with any answer text that reached the worker runner kept in `outbox/<id>.md` and its cited paths extracted from that answer. **Consumer action:** none.

### Changed

- A Claude brief that exits without a terminal result is recorded as `failed`, not `ok`.
