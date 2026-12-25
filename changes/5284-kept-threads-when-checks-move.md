### Fixed

- The Hub no longer reads every review thread of a large pull request again
  when a check ends just before a read is done. It keeps the threads and reads
  only the checks again, so a large pull request no longer stays unread while
  its CI runs.
