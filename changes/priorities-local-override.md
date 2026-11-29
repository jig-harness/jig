---
release: minor
---

### Added

- A dispatch host can keep one person's priorities in `$JIG_HOME/priorities.local.yaml` (default `~/.jig/priorities.local.yaml`), a `priorities/v1` record at the `individual` level that is never committed and never sent to a hub. When the file names a repository, through a selector in its tracker scope or a reference to its record, it overrides that repository's `.config/priorities.yaml` on this host from the next tick. Its objectives, classes, order and shares govern the ranking, report-only and under `priorities.enforce`. A reference to one of the repository's objectives takes that objective's selectors. A missing, blank or comment-only file changes nothing. **Consumer action:** none.
- The file is read failing closed. A dangling symbolic link, a file that is not regular, a file Git tracks, or a file or directory above it that another user owns or others may write is refused. So is a file that does not parse, is not an `individual` record, or holds a reference that does not resolve. A refused file blocks objective allocation on the host, with its reason in the tick's report, and never falls back to the repository's record. The machine file and the weights file read as before. On Windows a present file is refused until its ownership can be checked there. **Consumer action:** none.
- The tick's report names the file, its revision, whether it governed the repository's allocation and why it blocks allocation. `priorities.ts validate --local` checks the file, `priorities.ts shortlist --local` previews its shortlist against the dispatcher's newest ranking, and `jig doctor` (`dispatch:priorities-local`) and `jig dispatch check` report a present file that would be refused. **Consumer action:** none.
