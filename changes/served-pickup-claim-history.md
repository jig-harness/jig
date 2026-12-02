---
release: patch
---

### Fixed

- The dispatcher still watches a pickup it claimed for a served person when
  a relaunch stops before claiming. Released claims let the person's later
  work stay quiet.
