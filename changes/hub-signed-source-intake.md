---
release:
  hub: minor
---

### Added

- The hosted Hub package can take in signed GitHub and Linear webhooks and
  read both sources itself. A webhook only asks for a new read, so repeated,
  late and reordered deliveries end in the same state. When a read fails, the
  Hub keeps the facts it had and records the gap with its reason. It removes
  an item only after a complete scan has missed it and a direct read has
  confirmed that it is gone. The existing plugin remains the production Hub.
