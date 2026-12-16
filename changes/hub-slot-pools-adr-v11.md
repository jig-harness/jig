### Changed

- Updated the glossary definitions of slot pools and slot leases to match
  the adopted soft expiring-lease model under ADR-0016 v1.11, where active
  leases renew via per-host heartbeats, expire automatically after the
  lease lifetime plus drain margin, and fall back to local account caps
  offline.
