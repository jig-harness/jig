### Fixed

- A credential that reports private source observations to the Hub can no
  longer fill its storage. The Hub limits the reports and bytes it takes from
  each credential, and bounds and releases the pages of approval histories
  that never complete.
- A new commit on a pull request no longer stops a repository's reporting when
  its paged approval history is unchanged.
