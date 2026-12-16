---
release: patch
---

### Fixed

- On Jira, listing site labels (and the other offset-paged Jira listings) now notices a label or item deleted while the pages are read: the pager re-reads the item at the page edge and retries the page once when the listing moved, so a name that shifted onto the previous page is no longer missed, and `validate-labels.ts --check-tracker` no longer reports that label as missing from the tracker. **Consumer action:** none.
