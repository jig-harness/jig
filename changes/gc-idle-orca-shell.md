---
release:
  harness: patch
---

### Changed

- When every process holding a worktree is an Orca login shell asleep in the
  terminal foreground, with no live child and only its working directory in
  the tree, `jig gc` can name those shells by process ID and command line. The
  refusal reason names up to five and counts the rest. The shells still hold
  the worktree because an idle prompt looks like a builtin waiting for input.
