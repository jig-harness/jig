### Added

- The [integration runtime](../GLOSSARY.md#integration-runtime) can report
  bounded pages of private source observations and resume after interruption.
  The Hub includes handlers that check each report against the credential's
  source permissions before committing the batch. Deployment still requires
  wiring the handlers to enrollment and the source adapters.
  A page the Hub refuses for good is reported and dropped as a known gap, so
  one refused batch no longer stops the poller; a refusal that concerns the
  transport, credential, grant or Hub keeps its request pending.
  Each gap is recorded with the range that is missing, and a poll with
  `repair: true` reads only that range and clears what it covered. An inventory
  scan that did not finish is repaired by scanning the whole scope again.
  On the Hub, only a trusted read, which the Hub makes of the source itself,
  settles an approval history that two reports disagree about. An approval is evidence for at most ten minutes, for
  one head, base and set of requirements, and ends with the first trusted read
  that no longer states it.
