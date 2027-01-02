---
release:
  hub: patch
---

### Fixed

- One damaged record of a work item no longer takes the whole Work page,
  `work.list` and the export away from everybody. The item stays listed and says
  that Jig can't read it, and every other item is shown as before. The Hub's log
  names the item and its newest attempt (`hub.work-unreadable`), and an export
  names it as left out. A page that is open goes on and still gets every change
  of the other items. Health opens too, and says that no work may begin while
  the evidence of a launch with an unknown outcome can't be read. Hold, stop,
  retry and merge still refuse to act on a damaged item. The Inbox opened alone
  and the totals of past runs still end with an error, and so does every read
  while the disk or the database fails, or while a record that several items
  share is damaged, such as a hold.
