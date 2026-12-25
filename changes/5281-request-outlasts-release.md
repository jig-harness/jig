### Fixed

- **One more round** now leads to a round also when a machine claims it and
  gives it back before its agent starts, for instance because the account has no
  budget left or the machine shuts down. The Hub offers the round again for the
  same request, and three such releases in a row end the request.
