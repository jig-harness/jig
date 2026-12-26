### Changed

- The [M2 prose-facts checks](../modules/M2-generated-artifact-freshness/reference/prose-facts/README.md)
  (`check-registered-facts.ts` and `lint-derivable-counts.ts`) now read and
  search all Markdown files for a run inside one Worker with a shared
  60-second time limit, through [`lib/bounded-markdown.ts`](../lib/bounded-markdown.ts).
  When the limit passes or reading fails, the check names the file it was
  reading once reading has begun (or reports a startup failure without a file
  name), prints no partial findings from earlier files, and exits 2 so a run
  does not wait on a job timeout without saying where it stopped. Registry
  `command:` entries still run first under their own limit.
