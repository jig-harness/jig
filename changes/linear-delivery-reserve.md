### Fixed

- A Linear issue that a webhook names is read at once while the hosted Hub's
  first read of a large team runs, and after its listings have used their share
  of `sources.linear.callsPerHour`. One fifth of that allowance now stays free
  of listings. Before, such an issue could wait until the next full hour.
