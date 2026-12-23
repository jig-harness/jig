---
release: patch
---

### Fixed

- Credential lookups keep home-directory tools on the search path and exclude the repository checkout when one is supplied, regardless of where Jig starts.
- Credential lookups preserve a trusted executable's symlink name so programs can select the right command. A search skips matches that point into the checkout and tries later directories.
