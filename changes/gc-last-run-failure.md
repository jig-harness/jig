---
release:
  harness: patch
---

### Fixed

- `jig doctor`'s `gc:last-run` check reports the failure reason when the receipt
  records one. Collection runs now record reasons for inventory, proof, and
  removal failures. When more than one run in a row failed, the check says how
  many and since when, and marks the count as a minimum when the read reaches
  its limit or a receipt in between cannot be read. Doctor and status report an
  unknown last run when the newest receipts exhaust the read limit.
