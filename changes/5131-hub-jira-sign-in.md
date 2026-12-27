### Added

- The hub's program can sign in to a Jira Cloud site through an OAuth 2.0 (3LO)
  app and keep that sign-in: `consent-jira` asks for the consent once and checks
  what it reaches, and `renew-tokens` renews the access token, with the same
  checks each time, without giving the hub or the dispatcher the refresh token
  or the app's secret. All its files lie in one folder of root for each site and
  app, and the setting names only the account that may read the access token. On the hub's own machine the browser of the person who
  started it can come back through the front, so that nobody copies an address.
  The hub shows a sign-in that needs a person on Health and through Web Push,
  and counts its requests against an hourly budget. The token file it keeps is
  the one that `sources.jira` reads
  ([setup](../packages/hub/README.md#signing-in-to-jira)). **Consumer action:** none
  until you set a sign-in up. Before you go back to an older release, take an
  entry with the key `jira-sign-in` out of `sources.breakers`: an older hub
  refuses to start with it.
