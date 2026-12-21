---
release: patch
---

### Fixed

- GLOSSARY.md now defines the [prompt-cache prefix](../GLOSSARY.md#prompt-cache-prefix): the shared opening of an agent prompt that the model's prompt cache lets later calls read back, and what an early interpolated value invalidates. Each document that uses the term, including the shipped changelog entry that introduced it, now links its first use to the entry, and the skill-cache hygiene test's comment uses the glossary's term. The only file under `plugin/` is that test comment: a consumer sees nothing else. **Consumer action:** none.
