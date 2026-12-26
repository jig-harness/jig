---
release: patch
---

### Fixed

- The `/jig:audit` configuration check (`config-fit`) now reports mismatches
  between `do_item.agents.labels` and `do_item.agents.catalog` and the label
  taxonomy's agent family (`agent:` labels): a routing entry naming a label
  the taxonomy lacks, a catalog agent whose label the taxonomy lacks, and a
  taxonomy agent label with no `do_item.agents.labels` entry.
