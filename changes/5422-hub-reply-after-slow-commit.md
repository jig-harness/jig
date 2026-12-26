### Fixed

- If a slow PostgreSQL commit leaves the Hub too little time to sign a reply, the serving Hub asks the host to try again. A paused Hub still reports its pause.
