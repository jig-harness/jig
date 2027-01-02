---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub's recovery log can now store and replay up to five independently erasable texts in one entry, in one transaction on both SQLite and PostgreSQL. Each text is bound into the entry's hash chain and can be erased on its own while the others keep their wording and history, and no PostgreSQL routine or grant change is required. Nothing in this release writes the new form yet, and every entry the Hub writes today keeps its exact form, so the way back is unchanged until a later release starts writing such entries. From then on, an earlier release refuses to start while such an entry is the last one of its partition, and refuses every restore or rehearsal that has to repeat one. It starts only when a later entry of the old form stands above it in the same partition. The same holds on SQLite for a schema-13 release after `provision --schema 13`. Nothing is lost: go on with this release or a newer one. **Consumer action:** none.
