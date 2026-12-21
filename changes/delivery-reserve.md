### Fixed

- One fifth of `sources.linear.callsPerHour` now stays free of the hosted Hub's
  listings, for issues that a webhook names and for the checks before an offer.
  Before, the first read of a large team could use the whole allowance, and such
  an issue waited until the next full hour.
- A GitHub issue whose pickup label or `jig:hold` changes is read from the
  reserved fifth of `sources.github.callsPerHour` when a webhook says so. Before,
  it waited until the next full hour once its repository's share was spent.
