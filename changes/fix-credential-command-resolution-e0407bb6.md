---
release: patch
---

### Fixed

- Credential lookups keep home-directory tools on the search path and exclude the repository checkout when one is supplied, regardless of where Jig starts. A procedure's judge excludes the checkout it runs from.
- Credential lookups pass a trusted native executable's symlink name as its program name so it can select the right command; a `#!` script still sees its resolved path. A search skips matches that point into the checkout and tries later directories.
