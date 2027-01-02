# Which way a relation goes

Read this before you record a relation with `do-item tracker relate`, or when a
plan names one you are not sure how to write.

- `<KEY> blocks <TARGET>` means `<TARGET>` waits for `<KEY>`. "Blocked by" is
  written from the other side. In a draft for `create`, `blockedBy` lists the
  issues the new one waits for.
- `<KEY> related <TARGET>` links the two either way. A carve-out's two links are
  `related`, never `blocks` or `blockedBy`: the originating child and the epic
  must not wait on the carve-out.
- `<KEY> duplicate <TARGET>` means `<KEY>` is the copy, which the tracker may
  close, and `<TARGET>` is the issue that stays. Never mark an existing issue as
  the duplicate of one filed in this run.

`relations <KEY>` reports each relation from `<KEY>`'s side: `blocks`,
`blocked_by`, `related`, `duplicate` (`<KEY>` is the duplicate) and
`duplicated_by` (the other issue is a duplicate of `<KEY>`).
