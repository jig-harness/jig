---
release:
  hub: minor
---

### Fixed

- The hub no longer logs a refused webhook for a connection that ended without
  a delivery, such as an idle connection a proxy in front of the hub drops after
  the hub has already answered. A sender that gives up before the answer is
  named as such (check `sender-left`) instead of a bad request.

### Added

- The `hub.webhook.refused` log line names the sender, the event kind the
  sender's event header gives and the check the delivery failed, never its
  contents. Signed deliveries of kinds the hub does not use are answered 2xx and
  counted in a `hub.webhook.ignored` line.
- Health shows the webhooks the hub refused in the last hour, by sender, kind
  and check, to a viewer who sees every repository the hub serves, even when
  the hub reads no sources.
