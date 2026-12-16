---
release: minor
---

Workers can run under a soft turn budget so a slower worker wraps up and reports its findings before a harness turn cap ends the session.

### Added

- `jig worker run --max-turns <n>` and `workers.default_max_turns` / `workers.roles.<role>.max_turns` in `dispatch.yaml` and `dispatch.local.yaml` set a per-brief soft turn budget, overriding in the order flag, role, default. Claude Code receives the budget as `--max-turns`; the worker prompt states it after the brief so the worker wraps up and sends its structured findings with `file:line` citations before the cap cuts the session off. Brief manifests and telemetry records carry `max_turns` and `hit_turn_cap`; a brief stopped by its turn cap is recorded as `status: timeout` with its wrap-up answer kept in `outbox/<id>.md` and its cited paths extracted from that answer. **Consumer action:** none.
