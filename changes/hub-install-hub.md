---
release:
  hub: minor
---

### Added

- Create the hub's two system accounts, private secrets, settings, service
  units and private Tailscale Serve route, with a Unix feed socket that only
  the hub's account and root can enter, and start the hub and dashboard front
  after provisioning the hub database. A rerun keeps the marked artifacts of
  the same installation and refuses conflicts or public exposure.
