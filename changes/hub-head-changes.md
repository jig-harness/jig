### Changed

- The Hub's Work list and dashboard open faster on a Hub with many open pull
  requests: the Hub keeps when each one's head changed and no longer looks
  through all its stored reads. The first start after the upgrade brings the
  database to schema 13, which reads the stored reads of pull requests once.
  **Consumer action:** none. A release before this one cannot open the database
  afterwards.
