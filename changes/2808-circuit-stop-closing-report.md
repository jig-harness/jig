---
release: patch
---

### Fixed

- A drive that stops because a person's answer to its `round-ceiling` or `divergence-stop` park keeps it stopped no longer reports a tool failure. Its closing report and stop line name the park and the answer, with cause `needs-person` and a next step that carries the answer out or arms the drive with `--past-ceiling`. A drive that stops on a real exit-1 failure still reports `tool-failed` and asks a person to read the log.
