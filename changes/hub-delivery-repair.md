### Fixed

- The hosted Hub's `webhooks` lane now accepts up to 64 concurrent deliveries by
  default, counts and logs every refused webhook delivery as
  `hub.webhook.refused` with its closed code and no body, accepts newly bound
  sources within five seconds at cutover size, and answers `200 ignored` for
  signed Linear events from unconfigured teams in the configured organization so
  workspace-wide Linear webhooks stay enabled.

### Added

- The hosted Hub now repairs transiently refused or missed GitHub webhook
  deliveries (including across bursts, fences, pauses, and multi-hour stops) by
  scanning the GitHub App delivery log from a durable watermark in the work
  partition and requesting bounded, governed redeliveries for failed items only.
  An optional `sources.github.appTokenFile` supplies a separate GitHub App token
  for the delivery-log API when needed.
