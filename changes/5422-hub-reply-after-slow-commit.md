### Fixed

- When a database wait leaves a serving Hub too little time to sign a reply, the reply asks the host to try again. If the request may be sent only once, such as the admission of an effect, the reply says not to repeat it. A Hub that cannot reach its recovery log still reports `recovery-paused`.
