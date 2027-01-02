---
release:
  plugin: minor
  harness: minor
---

### Added

- Hosted Hub pickup orders now read the repository's pull-request templates and declared `pull_requests.title_format`, `pull_requests.title_pattern`, and `pull_requests.issue_link` settings from the order's base commit using the same template discovery rule as `do-item`, with clear rules for preserving headings, removing comment hints, ticking checkboxes only when run, picking one template from a folder without mixing, bounding file sizes, and refusing symbolic links. Review rounds continue not to rewrite pull request descriptions. **Consumer action:** none.
- New repository-only setting `pull_requests.instructions` in `.config/jig.yaml` naming a repository-relative regular file (at most 32 KiB) with pull-request writing instructions, read from the base commit by both the hosted Hub's pickup harness and `do-item pr-plan` ([configuration reference](../plugin/CONFIGURATION.md#pull_requests)). Symbolic links and paths outside the repository are refused, and harness precedence rules remain above repository pull-request templates and instructions. Update the plugin and every dispatcher before you add it: older ones do not know it. **Consumer action:** none.
