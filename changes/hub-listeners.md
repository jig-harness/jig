---
release:
  hub: minor
---

### Added

- The hosted Hub package can now serve webhooks, host traffic, viewer requests
  and optional browser sign-in on separate sockets. It verifies host requests
  before reading JSON and signs replies, including refusals and retry delays.
  The existing plugin remains the production Hub.
