---
release:
  harness: patch
---

### Fixed

- `work-batch` no longer aborts an epic proposal or drops remaining labelling gaps when checking an unsized issue's edit screen fails or times out; it keeps batchable issues, continues checking other issues while time remains, omits unreadable-screen issues from ordinary labelling-gap advice (and marks them as unchecked when held back under an epic), and records a warning naming every unreadable issue.
