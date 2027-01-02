---
release:
  hub: minor
---

### Added

- Operators can provision and start the installed Hub from a configuration file, serve Relay from a verified app build and check readiness locally. Starting fences the independent recovery log and signs host replies under the recovered authority. A provisioning that stopped part-way is refused at start and finished by running it again. Login and work-item requests still return refusals.
