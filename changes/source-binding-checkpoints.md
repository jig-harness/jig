### Added

- Signed Ed25519 checkpoints (`checkpoint.json`) for the hosted hub's protected [source-binding](../packages/hub/src/core/source-bindings/README.md) registry, bounding `mode.verify` reads to the commits after the latest verifiable checkpoint with no lifetime commit limit while enforcing out-of-band checkpoint authority, continuity across checkpoints, and rewrite detection for remembered heads.
