### Fixed

- One fifth of `sources.linear.callsPerHour` now stays free of the hosted Hub's
  listings, for issues that a webhook names and for the checks before an offer.
  Before, the first read of a large team could use the whole allowance, and such
  an issue waited until the next full hour.
