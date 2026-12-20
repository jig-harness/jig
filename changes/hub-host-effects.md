### Added

- The hosted Hub now answers an enrolled host that reserves, spends and reports
  a launch, a push or the opening of a pull request. It checks the lease and
  the grant again when the host spends the reservation, and a proven outcome
  frees the target for the next step of the same attempt. After a crash the
  host reports an effect it cannot account for as uncertain and never repeats
  it. Finding the commit or the pull request later still settles the effect,
  and so does proof that the worker of a launch is gone after the host or its
  service restarted. `resolve-effect` on the server shows an effect that
  nothing settles and records what its owner verified. No installed host
  command uses this yet.
