### Fixed

- A restarted dispatcher restores a runner's limit from a saved refusal, so a
  pickup refused by its account limit still passes over that runner until its
  reset time when the dispatcher stopped before the worker's session ended.
