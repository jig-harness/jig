---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The [integration runtime](../GLOSSARY.md#integration-runtime) can report
  bounded pages of private source observations and resume after interruption.
  It signs each request with the credential its host got by joining the Hub with
  `--role integration`. A page the Hub refuses for good is reported and dropped
  as a known gap, so one refused batch no longer stops the poller; a refusal
  that concerns the transport, credential, grant or Hub keeps its request
  pending. Each gap is recorded with the range that is missing, and a poll with
  `repair: true` reads only that range and clears what it covered. An inventory
  scan that did not finish is repaired by scanning the whole scope again.
- The installed Hub takes reports and inventories from
  [enrolled private connectors](../packages/hub/README.md#private-connectors).
  It checks each one against the connector's current grant when it commits,
  repeats the original reply to a repeated request and reads the reported items
  itself where it can. `connectors` in `hub.json` names the repositories that
  only a connector reads and the keys of providers that sign whole inventories.
  Only a trusted read, which the Hub makes of the source itself, settles an
  approval history that two reports disagree about. An approval is evidence for
  at most ten minutes, for one head, base and set of requirements, and ends with
  the first trusted read that no longer states it.
