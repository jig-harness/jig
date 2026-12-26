### Fixed

- `work-batch` no longer aborts an epic proposal or drops remaining labelling gaps when checking one unsized issue's edit screen fails or times out; it keeps batchable issues, continues checking other issues while time remains, and records a warning naming the unreadable issues.
