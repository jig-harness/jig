### Changed

- Running the one-machine Hub installer again asks only for what is missing or
  what GitHub refuses. It tests the saved GitHub tokens, says until when each
  one works, and asks nothing when nothing is missing. It replaces a token only
  after GitHub has refused it, and only by one for the same repository. When
  GitHub does not answer, it stops and changes no token. A saved Claude sign-in
  stays until you name a new one with `--agent-token-file`. Dependency
  directories that the machine owner allowed stay as well, while the harness is
  unchanged. See [run it
  again](../tools/hub-install/README.md#run-it-again).
