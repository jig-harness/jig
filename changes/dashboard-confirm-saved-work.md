---
release:
  hub: patch
---

### Security

- When the dashboard opens or reconnects online, it waits for the Hub to
  confirm the same sign-in and access before showing work it already holds.
  Offline, or when a request fails before any answer begins, the device still
  shows the saved list with its age. While a request waits or times out, the
  list stays hidden.
