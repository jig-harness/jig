### Added

- Repositories can set `pull_requests.merge.method` (`merge` or `squash`) in
  `.config/jig.yaml` on the base branch to choose the method the hosted Hub's
  publisher uses for dashboard merges when GitHub allows it.

### Fixed

- Dashboard merges now work in repositories and branches that allow only squash
  merging. The publisher reads the repository's allowed merge methods and active
  branch rulesets before sending, keeps merge commits as the default when both
  are allowed, never retries with another method after a refusal, and verifies a
  squashed commit's single base parent and attribution trailers on read-back.
