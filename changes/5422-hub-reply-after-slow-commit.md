### Fixed

- When a database wait leaves a serving Hub too little time to sign a reply, the reply asks the host to try again. A Hub that cannot reach its recovery log still reports `recovery-paused`.
