---
release:
  hub: patch
---

### Fixed

- An open Health page no longer stops the hub for about three seconds once a
  minute. The slot-use figures looked up each launch's model by walking every
  token line the hub had stored, so the read grew with launches times token
  lines. Each launch now reads only its own attempt's reports, a minute's
  refresh reads only the host reports added since the last one, and the read
  runs in short pieces that let other requests in between, shared by every page
  asking at once. The figures shown are unchanged.
