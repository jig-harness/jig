### Fixed

- The fleet-health report of `drive-pr` now says which read the shared REST
  budget's floor stopped. When the walk over the pull requests finished and
  only its closing re-read was refused, the gap says that pull requests
  updated during the listing may be missing; it no longer claims that pull
  requests deeper in the list were not read. Every figure is still named a
  lower bound.
