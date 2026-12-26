### Fixed

- **A write error in the recovery log's synchronous copy, followed by a power
  cut, no longer leaves a copy that every start refuses (jig#5400).** Only a Hub
  with `recoveryCopyPath` was affected, and the log itself lost nothing. A start
  that brings the copy up to date now writes the end of the copy to the disk
  again first, as it does for the log.
- The refusal of a damaged or empty copy beside a whole recovery log now names
  the copy and the step that helps: move the copy away and run `provision`. It
  named the log, or `rebuild-log`, which needs that very copy.
  **Consumer action:** none.
