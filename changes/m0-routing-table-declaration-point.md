---
release: patch
---

### Changed

- [M0's model routing policy](../modules/M0-instruction-architecture/reference/model-routing-policy.md#declaration-points-and-the-baseline) names the routing configuration's model table as a declaration point beside agent and skill metadata: it may name a family alias or a model ID the plugin's list of model families or an explicit tier declaration classifies, and the configuration loader is its check. The policy states once where an agent's or a skill's own pin and the routing table meet, and the audit criterion `model-pins-are-family-aliases` follows it, so a model the dispatcher passes from the routing table for a field the definition leaves open is no longer read as an invocation-time override. The glossary's *Model tier* entry and M0's mappings say the same.
