### Fixed

- A hosted Hub reads every page of a pull request's closing references
  before it decides whether an issue may start. A cut list still blocks
  with the issues it showed, and an unreadable list leaves the pull request
  unread and is retried instead of being taken to close nothing. An
  incomplete read still retracts no link that an earlier complete read
  recorded.
