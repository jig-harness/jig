### Changed

- A hosted dispatcher holds back how fast it writes while it prepares
  workspaces: 60 MiB each second for all of a host's checkouts and setup
  commands together. An install that copied every package wrote gigabytes in
  seconds, and a Hub on the same disk then waited for its own small writes. An
  attempt whose install writes 5 gigabytes starts about 80 seconds later. Set
  `preparationMiBPerSecond` in the host's configuration for another rate, such
  as a higher one on a host without a Hub whose disk keeps up. A host that
  cannot hold the rate says `preparation-pace-unavailable` once.
  **Consumer action:** none.
