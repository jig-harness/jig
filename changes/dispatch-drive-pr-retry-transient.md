---
release: patch
---

### Fixed

- Provider forwarder retries a pre-header socket reset (`ECONNRESET`) a
  bounded number of times on a fresh connection, and terminates a mid-stream
  reset cleanly downstream with a structured host/code warning. An exhausted
  reset answers `502 jig_upstream_error` carrying `transport: ECONNRESET`,
  which is the forwarder response `drive-pr` restarts on.
  **Consumer action:** none.
- `drive-pr` restarts a review or CI-repair pass that failed on a confirmed
  transient provider transport reset within `drive.pass_transport_retries`
  (default 2), without charging `drive.ci_repair_rounds` or parking the
  provider account, and a dispatcher no longer marks an isolated
  transport-reset re-arm as `needs-person` while that budget is unspent.
  **Consumer action:** none.
