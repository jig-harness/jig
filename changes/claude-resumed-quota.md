### Fixed

- Drives that resume a Claude session distinguish newly appended records from
  older records with the same timestamp. When a sign-in retry succeeds, the
  drive still reports the latest usage limit recorded during the pass.
