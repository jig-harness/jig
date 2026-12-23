### Fixed

- Merge readiness and the merge publisher read every page of a pull request's checks and review threads within the read's request budget. A late failed check or unresolved thread blocks the merge, and a page that cannot be read leaves the merge state unknown instead of ready.
