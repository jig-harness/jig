---
unreleased: "repository documentation and internal tooling (lib, modules, scripts)"
---

### Changed

- The [M2 prose-facts checks](../modules/M2-generated-artifact-freshness/reference/prose-facts/README.md)
  (`check-registered-facts.ts` and `lint-derivable-counts.ts`) now read and
  search all Markdown files for a run in one Worker with a shared 60-second
  limit ([`lib/bounded-markdown.ts`](../lib/bounded-markdown.ts)). When the
  limit passes or reading fails, the check names the file, prints no partial
  findings, and exits 2; registry `command:` entries still run first under
  their own limit.
