### Fixed

- Relay can start a GitHub issue with a numeric repository ID. Dispatch adds
  the Hub's configured GitHub pickup label with your own credential. Set
  `sources.github.pickupLabel` to enable it. The Hub evaluates the issue
  before offering it to a host.
