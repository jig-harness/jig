---
release: patch
---

### Fixed

- A serialized area whose converged leader has failing checks can drive an expedited fix when the rest of the group has converged and no drive is active.
- A systemd wake can load a file-backed credential from a source using supported unit specifiers such as `%h`. An unsupported specifier is named in the refusal, and the request stays pending for the timer.
