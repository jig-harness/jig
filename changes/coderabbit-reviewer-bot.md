---
release: patch
---

### Fixed

- Setting `review.reviewer_app: coderabbitai` selects CodeRabbit’s bot account by default for bot-thread discovery and safe chat acknowledgements. An explicit `review.bots` list replaces the default bot list used for bot-thread discovery and chat acknowledgements; reviewer evidence is read from `review.reviewer_app` and `review.reviewer_check_pattern`, independently of that list.
