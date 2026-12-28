# fix-ci: the Repair-Origin statement

A CI repair is a repair change: it states which change introduced the defect
it repairs, in one `Repair-Origin` commit trailer, read from history alone
without a call to the forge.

- `Repair-Origin: none` when investigation establishes that the defect is not
  a regression: present since the code was first written, or caused outside
  the repository. A `pre-existing` verdict from the fresh-base probe shows
  only that the failure is already on the base, not that no earlier commit
  introduced it.
- `Repair-Origin: #<PR> (bisect)` or `Repair-Origin: <commit> (blamed lines)` —
  a change: the pull request or commit that introduced the defect, with how
  it was established (a bisect, the blamed lines, or a base probe when the
  branch has a single change). A `change` verdict from the fresh-base probe
  shows only that the test or check passed on the base and failed on the
  branch, not which commit on a multi-commit branch introduced the defect: on
  a multi-commit branch, isolate the introducing commit first (for example
  with bisect) before naming it, or record `Repair-Origin: unknown`.
- `Repair-Origin: unknown` when the origin was looked for and not
  established.

One change carries exactly one statement. `unknown` is always acceptable,
so the statement costs nothing to satisfy honestly; a guessed origin is
worse than `unknown`, so never guess. Write it in the commit message that
`ci-fix-message.txt` holds before committing.

For a stale test fixed inline (the base probe's verdict is
`pre-existing`), the commit states `Repair-Origin: unknown` unless
investigation establishes the introducing change or establishes that the
defect is not a regression (`none`).
