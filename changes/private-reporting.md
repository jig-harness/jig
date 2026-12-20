### Added

- The [integration runtime](../GLOSSARY.md#integration-runtime) can report
  bounded pages of private source observations and resume after interruption.
  The Hub includes handlers that check each report against the credential's
  source permissions before committing the batch. Deployment still requires
  wiring the handlers to enrollment and the source adapters.
  A page the Hub refuses for good is reported and dropped as a known gap, so
  one refused batch no longer stops the poller; a refusal that concerns the
  transport, credential, grant or Hub keeps its request pending.
