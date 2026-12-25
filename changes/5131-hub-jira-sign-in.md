### Added

- The hub's program can sign in to a Jira Cloud site through an OAuth 2.0 (3LO)
  app and keep that sign-in: `consent-jira` asks for the consent once and checks
  what it reaches, and `renew-tokens` renews the access token without giving the
  hub or the dispatcher the refresh token or the app's secret. The hub does not
  read Jira issues yet
  ([setup](../packages/hub/README.md#signing-in-to-jira)).
