### Added

- One Hub can serve the repositories of several GitHub owners, such as an
  employer's organization and your own, each with its own credential. The
  Hub's `github.owners` names a token file per owner, which also reads that
  owner's registry, and the publisher's `tokenFiles` does the same for
  pushes and pull requests. A request never carries another owner's token,
  each owner has its own breaker and budget, and a repository whose owner has
  no credential is refused at startup. `renew-tokens` renews the files of
  several App installations, one per owner, and one installation's failure
  leaves the others renewed
  ([setup](../packages/hub/README.md#configuring-the-sources)).
