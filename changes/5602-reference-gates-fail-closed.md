---
release: minor
---

### Fixed

- Three reference gates now fail closed when they checked nothing or when a
  change switched them off. **Breaking:** M5's `adr-rules-check` refuses an
  unreadable or empty rules catalog, an unknown, repeated or multi-line field,
  an unknown or empty severity, a repeated rule id, a rule without a pattern,
  and a named file that does not exist unless the change deletes it, and a
  pass reports how many rules and files it read; copied
  catalogs with a misspelt key, field or severity now exit 2. M5's
  `check-skeleton-adr` counts an inventory edit as authority only for a
  protected file whose own parsed entry was added, removed or changed, so a
  comment, a reordering or another file's entry no longer authorizes it; a
  change that relied on such an edit, or on an inventory edit alone, may turn
  red. M7's `check-pr-target-safety` treats `issue_comment` and `workflow_run`
  as privileged triggers, with pull refs and the triggering run's head
  untrusted, while a base-only checkout still passes; a copied workflow that
  checked out such a head now fails; it pairs a checkout with an execution
  path only inside one job. **Consumer action:** required at configuration,
  instructions. Teams that copied these gates take the updated gate files,
  fix copied rules catalogs that `adr-rules-check` now refuses (an omitted
  severity still means `warning`), and run it in CI as M5's mappings show:
  from a pinned Jig checkout, with the catalog from the base commit, on the
  changed code files only.
