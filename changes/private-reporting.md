### Added

- The [integration runtime](../GLOSSARY.md#integration-runtime) can report
  bounded pages of private source observations and resume after interruption.
  It signs each request with the credential its host got by joining the Hub with
  `--role integration`. A page the Hub refuses for good is reported and dropped
  as a known gap, so one refused batch no longer stops the poller; a refusal
  that concerns the transport, credential, grant or Hub keeps its request
  pending.
- The installed Hub takes reports and inventories from
  [enrolled private connectors](../packages/hub/README.md#private-connectors).
  It checks each one against the connector's current grant when it commits,
  repeats the original reply to a repeated request and reads the reported items
  itself where it can. `connectors` in `hub.json` names the repositories that
  only a connector reads and the keys of providers that sign whole inventories.
