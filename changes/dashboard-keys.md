---
release:
  hub: patch
---

### Added

- The dashboard works from the keyboard. **j** and **k** move through the rows of
  Work, Merge and the Inbox, and the details beside the list follow. **g** and a
  letter open a page, **/** goes to the list's search, and **?** or **Ctrl+K**
  opens the search window. That window now lists the pages with their keys and
  has a switch for the single letters.

### Changed

- The details beside a list stay in view while the list scrolls, and scroll on
  their own when they are longer than the window.
- Work leaves out the priority of an item that has none, and the whole column
  when no item in the list has one.
- On a narrow screen each pull request on the Merge page says **View details**.

### Fixed

- An issue ranks a pull request on the Merge page only when its stable ID
  matches too. The list of possible overlap says when it may be incomplete.
