---
release:
  hub: minor
---

### Added

- The Hub's Inbox has a tab for pull requests, with the controls from the Merge page, so you can merge without leaving the Inbox. **Merges** lists the ready pull requests that you may merge, in the suggested order with the reason and the changed lines, and those whose review was asked of you by name. An opened one stays open from your press to GitHub's answer. The other open pull requests are a number with a link to Work, and an opened one that does not wait for you says why. The tab covers all your repositories, also while the other pages show fewer. The Merge page still lists every open pull request. The number on the app's icon and in the page's title still counts ready pull requests.

### Changed

- The Inbox counts each pull request once, and only if it waits for you: a ready one that you may merge, or one whose review was asked of you by name. The tabs, the menu, the new number beside the title and the list say the same, on every page, also for a pull request with a conflict that Jig did not open. A draft is not counted. While the first list is still loading, a number has a plus sign. A pull request leaves the number once Jig has your request to merge it. If you reload the page before GitHub answers, it is counted again until then. One with auto-merge on is not counted, unless its review was asked of you by name. Work lists reviews asked of a team, and those where Jig cannot tell which login is yours. **All** shows up to three pull requests, with a link to **Merges** when there are more. A link to an item about a pull request opens it, unless that item has left the Inbox.

- Under **Merges**, new pull requests stand after the rows already shown. One that stops being ready keeps its place with its new status while it is open, and is no longer counted unless its review is asked of you. When a row above leaves, the rows below it move up.
