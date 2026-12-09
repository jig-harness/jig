---
release: minor
---

### Added

- The follow-up's merge facts carry `links`: every tracker item a merged pull
  request names, with how it links it (`closes`, `contributes` or
  `ambiguous`) and the sources that say so (description, title, branch name,
  the forge's own closing link on GitHub Issues). A title's closing keyword
  counts on Linear only, after any Conventional Commits type.
  `followup.ts references` prints the items it names without closing them,
  with the comment naming the merge that the tracker arm posts on each,
  marked so that a run again does not post it twice.

### Fixed

- The post-merge follow-up no longer moves an item to its post-merge state
  only because the pull request's branch name carries its key, or because
  the description references it without a closing keyword. Such an item
  keeps its state and gets a comment naming the merged pull request and its
  merge commit. An item whose links disagree (a closing title, or the
  forge's closing link, beside a description that only references it) is
  moved nowhere: the report names it and what disagreed, and the run ends
  failed for a person. A repository with `pull_requests.issue_link: refs`
  still moves the item its `Refs <KEY>` line names; under `closes` and
  `none`, an item moves only when a closing link names it.
