---
release:
  hub: minor
---

### Changed

- The Hub dashboard's Inbox asks a plain question for each item, says why it waits and what a press leads to, and names every changed and protected file before you publish. You can merge a ready pull request on its card, and what you publish, retry or merge stays under Recent outcomes with what the Hub reports now.
- Publish, Release and Merge on an Inbox card act only on the result, hold or commit that the card shows. When a newer one has replaced it, the card says so and links to Work or Merge. With a Hub that does not name what it shows, the link stands in place of the button.
- Work and Merge name each hold and stop in force and release one at a time. Stopping or retrying an attempt says which attempt it is about, and asks again when another one has started. A merge that you confirm on older evidence is refused instead of sent again. With a Hub that does not name its holds and attempts, Work and Merge offer none of these and say so.

### Fixed

- After a Hub restart, a review round or follow-up of a pull request that was handed over is offered as soon as its host is back. It could wait a minute before.
