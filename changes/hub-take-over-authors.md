### Added

- `takeOverAuthors` on a repository in the Hub's configuration lists logins,
  such as your own or `dependabot[bot]`. The Hub takes over an open pull request
  of theirs once it has a conflict, a failed required check or an open review
  thread, with the same checks as the `take-over` command. A healthy one waits
  for a person and gets no follow-up. At most three are
  repaired at once. Nobody is listed by default. Remove the
  field before you go back to a release that does not know it.
