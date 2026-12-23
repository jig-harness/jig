### Fixed

- A dashboard snapshot load whose pages shrank after a slow link now asks
  for larger pages again once the link answers well within the page's
  deadline. After a stall, the load returns to full-size pages instead of
  asking for one row per page for the rest of the snapshot.
