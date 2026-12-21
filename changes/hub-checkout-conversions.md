### Fixed

- Hub workers accept clean checkouts with Git line-ending, ident, and working-tree encoding conversions. They verify the exact bytes from committed attributes and report changed files in the dashboard. A committed path that names an external filter is refused because the harness cannot establish its checkout bytes without running the filter.
- Isolated agents keep the checkout's line-ending settings when staging patches for publication.
