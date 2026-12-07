---
release: patch
---

### Fixed

- The hub checks for fresh GitHub webhook failures on every redrive run. It
  asks newest first, skips deliveries older than the reconciliation sweep
  interval, and reports skipped and still-pending counts. Each scheduled run
  can send up to 80 redelivery requests, and a log scan cut short goes on from
  its older pages in the next run. A retried
  delivery with no record of a request waits until its first attempt is read,
  so earlier redeliveries count toward the limit of three.
