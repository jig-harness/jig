---
release: patch
---

### Fixed

- On Jira, listing site labels (and the other offset-paged Jira listings) now notices one or more labels or items deleted while the pages are read: the pager walks back to the first item it has not kept and retries the page once from there, so names that shifted onto the previous page are no longer missed, and `validate-labels.ts --check-tracker` no longer reports a deleted label as missing from the tracker. **Consumer action:** none.
