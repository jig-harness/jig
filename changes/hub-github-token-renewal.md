### Added

- The hosted Hub package now ships `renew-github-token <configuration>`, a
  host-side command run by a 15-minute operator timer outside the Hub's service
  account. It signs a GitHub App token request with a private key the Hub cannot
  read, atomically writes the fresh installation token to `registryTokenFile`
  and `github.tokenFile` (mode `0600`, owned by the Hub service account,
  replaced by rename) so the Hub keeps running without a restart, and emits the
  named `github-installation-token-renewal-failed` alarm with the active token's
  expiry time whenever renewal fails.
