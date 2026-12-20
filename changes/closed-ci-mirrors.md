### Changed

- The workflow-convention lint accepts the exact guard for skipping a
  required check on closed pull request mirrors. Open mirrors still need
  their own concurrency keys and a step that repeats the real verdict.
