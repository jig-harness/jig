### Fixed

- `drive-pr` no longer marks a failed CI-diagnosis outcome write as retry-safe
  while the started diagnosis reservation remains in drive state, preventing an
  automatic re-drive from overwriting an unrecorded diagnosis as interrupted,
  and its Ready-mark error hold notice now prints the runnable
  `jig skill drive-pr ci-hold release` command instead of a bare `ci-hold.ts`
  script name.
