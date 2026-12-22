### Fixed

- `jig doctor`'s `gc:last-run` check names why the latest run failed, from
  the receipt's own failure reason, instead of only that the run exited
  nonzero. When more than one run in a row failed, it also says how many and
  since when, and marks the count as a minimum when the read reaches its
  limit or a receipt in between does not read.
