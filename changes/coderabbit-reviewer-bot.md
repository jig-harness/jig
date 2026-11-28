---
release: patch
---

### Fixed

- Setting `review.reviewer_app: coderabbitai` selects CodeRabbit’s bot account by default for bot-thread discovery and safe chat acknowledgements. An explicit `review.bots` list replaces that default for bot-thread discovery and chat acknowledgements. Reviewer evidence is read from `review.reviewer_app` and `review.reviewer_check_pattern`, whatever `review.bots` says.
