### Fixed

- The Hub follows up merges from authors listed in `takeOverAuthors` even
  when their pull requests never needed repair. It can recover missed
  deliveries for merges up to seven days old, starting from when the Hub
  first recorded the author as enabled.
