---
release:
  plugin: patch
  harness: patch
---

### Changed

- `/jig:plan-epic sweep` reads many epics per tracker request, on GitHub Issues,
  Linear and Jira: their descriptions and children together, then the children
  with their relations, with at most four reads in flight. Before, it read one
  epic after the other, with requests of its own for each epic and each child,
  so a repository with many epics could reach the sweep's 15-minute limit or
  spend much of its tracker allowance. An issue with more children, relations
  or comments than one page holds is still read on its own. The ranking and the
  output are the same.
