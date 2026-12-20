### Added

- The hosted Hub now answers an enrolled host that reserves, spends and reports
  a launch, a push or the opening of a pull request. It checks the lease and
  the grant again when the host spends the reservation, and a proven outcome
  frees the target for the next step of the same attempt. After a crash the
  host reports an effect it cannot account for as uncertain and never repeats
  it. No installed command uses this yet.
