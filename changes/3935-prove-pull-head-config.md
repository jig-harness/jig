### Security

- Local runs of the [standalone harness](../GLOSSARY.md#standalone-harness)
  (`jig run`, including `drive-pr`) now read the `.config/jig.yaml` at a target
  pull request's head commit before starting and prove every repository and
  tracker it names (alone and merged with the person's layers) in addition to
  the start configuration, refusing with `authority-unverified` when the head
  configuration names a managed repository, another tracker, a project board, a
  symlink or an unreadable file
  ([Without a hub](../packages/README.md#without-a-hub)).
