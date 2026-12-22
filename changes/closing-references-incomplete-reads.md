### Fixed

- A hosted Hub reads every page of a pull request's closing references
  before it decides whether an issue may start, and keeps every reference
  it read. A list cut by a failed later page or by the read's page limit
  still blocks the issues it showed, and the pull request stays due for
  another read. A list whose first page is unreadable leaves the pull
  request unread and is retried instead of being taken to close nothing.
  An incomplete read still retracts no link that an earlier complete read
  recorded.
