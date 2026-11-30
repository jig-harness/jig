---
release: patch
---

### Changed

- The feature pages, the factory page and the glossary say the process
  runtime is built: on Linux and macOS a host chooses it in its machine
  dispatch file, and Orca stays the default. The glossary names the
  machine dispatch file.
- The glossary has an entry for attaching to a dispatched run and a
  person's take-over of one, told apart from a drive's takeover, and the
  plugin's README and configuration reference link it.

### Fixed

- A `jig dispatch log`, a `jig dispatch attach` without `--take-over` or a
  steward's `read` run from a plugin copy newer than the dispatcher's no
  longer migrates the host's state database across a step the dispatcher's
  copy cannot read, which left every tick refused until the host updated. Such a command migrates only across additive
  steps, and otherwise reads the database as it is.
- `jig hub serve` reports each error the hub drops on purpose as a
  `hub.dropped` event through its observability port, with the reason and
  the error's kind and code, where before it wrote them only to the
  machine's debug log.
