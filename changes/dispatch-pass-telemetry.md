---
release: minor
---

### Added

- Dispatched pass usage rows (`pass_usage` in the dispatch state database, described in [RECORDS.md](../plugin/RECORDS.md)) now record the plugin release (`release`), an optional skill variant identifier (`skill_variant`), the assigned [route](../GLOSSARY.md) (`route_agent`, `route_tier`, `route_model`, `route_effort`), and for pickups whether implementation ran in a subagent (`delegation` and `delegated_role`, reported via the closing report's optional `delegation` field or recorded as `unknown` when unreported). Existing state databases migrate additively, keeping earlier rows unchanged. **Consumer action:** none.
- Codex pass usage now discovers child subagent rollouts linked by `session_meta`, counts their tokens once in the pass totals and `subagent_tokens`, and splits them by recorded role in `subagent_roles`. Harnesses that expose no subagent transcripts keep empty subagent counts rather than zero. **Consumer action:** none.

### Fixed

- Dispatched pass usage now records the model the pass's own session transcript actually ran on in `pass_usage.model`, keeping it empty when the session transcript names no model instead of filling it in from the assigned route or from a subagent's transcript.
- Dispatched pass usage now leaves every route field empty unless routing actually derived a route, and still records a pickup usage row as delegation `unknown` when its closing report remains unreadable after the bounded settlement retries.
- Subagent role names containing spaces, characters outside `[\w.:@/-]`, control characters, or more than 100 characters are now normalized to bounded, printable, deterministic role keys instead of being grouped under `unknown`. Only subagents with no recorded role, unreadable metadata, or a role literally named `unknown` are counted under `unknown`.
