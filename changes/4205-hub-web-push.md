---
release:
  hub: minor
---

### Added

- Hosted Hub [Web Push](../GLOSSARY.md#web-push) support: `push-init <configuration>` creates a mode-`0600` ECDSA P-256 [VAPID](../GLOSSARY.md#vapid-voluntary-application-server-identification) key beside `signingKeyFile` without printing private key material; Web Push stays off until that key exists. Adds optional viewer routes `push.config`, `push.subscribe` (capped at 10 devices per viewer), and `push.unsubscribe` behind exact `Origin` and `X-Jig-Csrf`, storing ephemeral subscriptions and deduplication state outside SQLite backups in `<databasePath>.push`. Delivers encrypted Web Push notifications asynchronously through the governed outbound transport with [DNS pinning](../GLOSSARY.md#dns-pinning), private/loopback/metadata IP rejection, no redirects, live grant and repository re-verification before every send, burst summaries, old-backlog suppression, and immediate `404`/`410`, revocation, and logout cleanup ([design](../design/hub-mobile.md)). `hub.sqlite` does not change and an older release ignores both new files; when going back, delete `<databasePath>.push` so that no subscription outlives a revocation made on the older release (each device is then switched on again).
