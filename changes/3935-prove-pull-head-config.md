### Security

- Local runs of the [standalone harness](../GLOSSARY.md#standalone-harness)
  (`jig run`, including `drive-pr`) now read the `.config/jig.yaml` at a target
  pull request's head commit before starting and prove every repository and
  tracker it names (alone and merged with the person's layers, with and without
  the `JIG__` environment overrides) in addition to the start configuration,
  refusing with `authority-unverified` when the head configuration names a
  managed repository, another tracker, a project board, a symlink or an
  unreadable file, or when `JIG_HOME` or `JIG_OVERLAY` is a relative path
  ([Without a hub](../packages/README.md#without-a-hub)).
