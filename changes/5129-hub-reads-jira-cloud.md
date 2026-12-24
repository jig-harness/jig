### Added

- The hosted Hub reads issues from Jira Cloud: `sources.jira` names a site, its
  projects and the repository each one goes to. A Jira issue then shows in Work
  with its key and link, its status, priority and blockers. The Hub only reads
  Jira, and the dispatcher cannot claim a Jira issue yet, so leave out
  `pickupLabel` for now. A Hub without `sources.jira` works as before.
