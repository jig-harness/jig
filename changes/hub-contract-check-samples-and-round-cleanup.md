---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The hosted hub contract's checks and samples now cover integer fractions
  inside positive bounds, duplicate list items at `maxItems`, kind-to-schema
  pairing for alternate replies, feed events and shared frames, and other
  messages that reuse a request or reply schema.
- The protocol contract check compares the generated `messages.ts` to the
  generator's text instead of accepting any file.
- A failed drive round leaves a clean workspace: the untracked files and
  folders git does not ignore, also ones holding their own git repository,
  are removed with the reset, so the next round no longer refuses it as
  dirty. Ignored files stay, as the next round's check does not read them.
- The protocol package's Turborepo inputs include `biome.json`, so a
  formatter change invalidates derived generation.
- The level-1 drive handoff says how to observe a local loop, which holds a
  lease rather than a driver lock. **Consumer action:** none.
