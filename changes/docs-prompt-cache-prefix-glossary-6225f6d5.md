---
release: patch
---

### Fixed

- GLOSSARY.md now defines the [prompt-cache prefix](../GLOSSARY.md#prompt-cache-prefix): the shared opening of an agent prompt that a model's prompt cache may let an eligible later call read back, and what an early interpolated value invalidates. Each document that uses the term, including the shipped changelog entry that introduced it, now links its first use to the entry, and the skill-cache hygiene test's comment uses the glossary's term. **Consumer action:** none.
