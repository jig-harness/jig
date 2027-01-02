---
release:
  plugin: patch
---

### Changed

- Correction to the 0.349.0 release notes: the standalone dispatcher's
  receipt marks a
  pickup `expedited` only when its priority let it pass an overlap that
  would otherwise have placed it below tier 1 and neither its patience nor
  a promotion had already cleared it. Bypassing an open pull request hold
  in a serialized area alone does not produce the mark. The term is now
  defined in the [glossary](../GLOSSARY.md#expedited-pickup), and the
  design and configuration reference link to it. **Consumer action:** none.
