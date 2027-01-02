---
release:
  hub: minor
---

### Added

- The Hub's Inbox shows the reviews asked of you by name also when your repositories have several owners, with one login for all of them or one for each. A review counts as yours only if it names the login you have for the repository's owner. Before, people with several owners found their reviews only in Work. Where Jig cannot tell which login is yours, the review is not counted. **Merges** shows a warning with a link to Work when it sees one of those review requests among the open pull requests it leaves to Work. An administrator sets the logins with `forgeLogin` or `forgeLogins`. The Hub and its dashboard both need this version.
