---
release:
  harness: minor
  hub: minor
---

### Added

- The hosted Hub's protected [source-binding](../GLOSSARY.md#source-binding)
  registry supports [Ed25519](../GLOSSARY.md#ed25519)-signed
  [checkpoints](../GLOSSARY.md#checkpoint) in `checkpoint.json`. Verification
  reads only the commits after the latest verifiable checkpoint, removing the
  lifetime commit limit. It checks the configured
  [checkpoint authority](../GLOSSARY.md#checkpoint-authority), the
  [continuity proof](../GLOSSARY.md#continuity-proof) and the ancestry of
  remembered heads.
