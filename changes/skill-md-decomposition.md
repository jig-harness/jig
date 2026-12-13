---
release: patch
---

Decompose `do-item` into an operative core with indexed references, route headless `drive-pr` repair and backlog-verification passes directly to compact task prompts, and add tables of contents to all long skill references.

### Changed

- Slimmed [`do-item`](../plugin/skills/do-item/SKILL.md) from 2,330 lines (148 kilobytes) to a 425-line (22-kilobyte) execution core, moving detailed tables, rare branches, epic reconciliation, and dispatched-pass rules into indexed `references/` pages, and sharpened [`drive-pr`](../plugin/skills/drive-pr/SKILL.md)'s pointers to `resolve-review-comments` so passes open only the section a finding needs. **Consumer action:** none.
- Routed headless `drive-pr` `ci-repair`, `ci-diagnose`, `conflict-resolve`, and `backlog-verify` passes directly to compact task prompts (or `/jig:fix-ci` / `/jig:resolve-conflicts` plus a pass footer) instead of loading `drive-pr/SKILL.md` solely to branch at section 0. **Consumer action:** none.
- Added tables of contents to all 12 long skill reference files across `plugin/skills/*/references/`, bringing `check-skill-authoring.ts` `reference-toc` findings to zero. **Consumer action:** none.

### Fixed

- Ignored same-file Markdown heading anchors (`](#...)`) when counting `issue-density` in [`check-skill-authoring.ts`](../modules/M0-instruction-architecture/reference/skill-authoring/check-skill-authoring.ts) so tables of contents with numbered headings do not trigger false issue-ID findings. **Consumer action:** none.
