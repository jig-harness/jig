### Added

- The hosted Hub reads issues from Jira Cloud: `sources.jira` names a site, its
  projects and the repository each one goes to. A Jira issue then shows in Work
  with its key and link, its status, priority and blockers. Before the Hub offers
  an issue by its label, it reads the issue and its blockers from Jira once more,
  and offers it only if that worked and nothing changed. An issue that Jira
  fails to show waits longer each time, and the others go on. The Hub only reads
  Jira, and the dispatcher cannot claim a Jira issue yet, so leave out
  `pickupLabel` for now. A Hub without `sources.jira` works as before.
