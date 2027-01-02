---
unreleased: "repository documentation and internal tooling (AGENTS.md, FACTORY.md, FEATURES.md, GLOSSARY.md, README.md, ROADMAP.md, design, docs)"
---

### Changed

- Updated the visitor pages and the glossary to describe Jig in two steps: in
  your session (for work outside managed scope, with no server) and with a
  hub (where Jig runs work on one machine or many, with hub placement and
  per-source webhook or scheduled intake as settings of that step). The pages
  distinguish the `v0.442.6` release line (its timer dispatcher and earlier
  optional hub) from the scheduling hub on `main`, and adopt `machine`
  in place of `host` for computers where agents work
  ([ADR-0037](../docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)).
  **Consumer action:** none.
