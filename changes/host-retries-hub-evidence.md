### Fixed

- When the Hub stops answering an evidence read before a review round or
  follow-up starts, the dispatcher retries while the attempt's lease lasts.
  Other agents on the same machine keep running under their own leases.
