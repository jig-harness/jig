---
release:
  plugin: patch
  harness: patch
---

### Added

- The `/jig:audit` configuration check (`config-fit`) compares
  `do_item.agents.labels` with the label taxonomy and reports differences as
  `taxonomy:do_item.agents.labels`: a routed label the taxonomy does not
  define and, where the routing uses the taxonomy's `agent:` labels, one of
  them that neither `do_item.agents.labels` nor
  `do_item.agents.codearea_areas` routes. The comparison ignores surrounding
  white space and letter case, with one exception. A label written in a
  different case can be reported as undeclared when its category prefix
  ends in a Greek capital sigma (`Σ`).
