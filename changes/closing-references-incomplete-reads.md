### Fixed

- A hosted Hub reads every page of a pull request's closing references
  before it decides whether an issue may start. A list cut by a failed later
  page or by the read's page limit still blocks the issues it showed, and the
  pull request stays due for another read. A read that ends because the
  repository left the Hub keeps nothing. An incomplete read retracts no link
  that an earlier complete read recorded.
- A hosted Hub also reads which open pull requests an issue says will close
  it. An issue waits for such a pull request even when the pull request's own
  closing references cannot be read, while other issues of the repository
  start. An issue whose list cannot be read whole waits alone
  ([offer an issue to a host](../packages/hub/README.md#offer-an-issue-to-a-host)).
