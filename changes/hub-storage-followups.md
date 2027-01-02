---
release:
  hub: patch
---

### Security

- The hosted Hub checks repository scope when a machine claims an offer, checks
  owner eligibility and repository scope before acquiring an owner lease, and
  verifies that a feed acknowledgment matches its Hub-issued checkpoint.

### Fixed

- A trusted source read records which webhook deliveries it refreshed. Approval
  receipts keep a digest of review details, and expired copies of those details
  in older receipts are removed during upkeep.
