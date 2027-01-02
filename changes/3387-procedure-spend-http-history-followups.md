---
release:
  harness: patch
---

### Fixed

- Reconciling an unresolved procedure judge charge now also updates the shared
  provider budget and hourly outbound cost ledger idempotently, keeping the
  attempt marked for recovery if either shared write fails, so an account's
  daily spend and cost totals reflect the verified charge whether it is below
  or above the reservation. A charge known at settlement is counted once when
  recovery retries it, a correction made after its hourly row was removed
  adjusts the surviving repository breakdown instead of counting the request
  twice, and a correction whose aggregate or repository identity does not match
  the original record is refused as retryable without clearing another launch's
  unknown charge. A historical record that kept no row identity is corrected
  only when its procedure pass row matches and its hour holds no other
  operation. **Consumer action:** none.
- The governed HTTP transport now accepts a pre-send refusal hook (`beforeSend`)
  so a request refused after admission never enters `fetch`, records zero
  requests in the shared outbound ledger, and does not place the destination on
  the run's unanswered hold. **Consumer action:** none.
- Evidence snapshot collection now enforces a total deadline and propagates
  cancellation into every `History` Git command and reader, closing the
  temporary Git repository promptly even if a reader stalls.
  **Consumer action:** none.
