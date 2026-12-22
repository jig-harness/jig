### Fixed

- The audit sheet's scroll router no longer evicts unsaved scroll positions that remain reachable through browser Forward navigation. It now mirrors the session-history key stack and drops only entries whose history state has caught up or that a new navigation discards from history, so stepping Forward after more than twenty immediate Back departures restores each entry's last position.
