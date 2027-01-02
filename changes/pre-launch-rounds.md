---
release:
  hub: patch
---

### Fixed

- The Hub no longer counts a repair round that was released before its agent started toward the round limit or the two rounds without progress. A launch that was only reserved, or that the runner refused outright, counts as not started. Once three rounds in a row end before their agent started, they count like started rounds, so a failure that stays still reaches a person at those limits. Rounds that a host refuses because GitHub shows it the pull request held or closed stay out of those limits. After three of them in a row on one commit, while the Hub's own reads show neither, the pull request goes to a person instead of being offered again. A new commit, an agent that starts, or a Hub read that shows the hold or the closed pull request begins that count again.
