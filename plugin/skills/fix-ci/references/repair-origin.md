# fix-ci: the Repair-Origin statement

A CI repair is a repair change: it states which change introduced the defect
it repairs, in one `Repair-Origin` commit trailer, read from history alone
without a call to the forge.

- `Repair-Origin: none` when the fresh-base probe found the failure
  pre-existing on the base, or the defect is not a regression: present
  since the code was first written, or caused outside the repository.
- `Repair-Origin: #<PR> (base probe)` or `Repair-Origin: <commit> (bisect)` —
  a change: the pull request or commit that introduced the defect, with how
  it was established (a bisect, a base probe, the blamed lines). When the
  base probe's verdict is `change` (the failure belongs to the branch),
  name that change; otherwise name the change another check established.
- `Repair-Origin: unknown` when the origin was looked for and not
  established.

One change carries exactly one statement. `unknown` is always acceptable,
so the statement costs nothing to satisfy honestly; a guessed origin is
worse than `unknown`, so never guess. Write it in the commit message that
`ci-fix-message.txt` holds before committing.

For a stale test fixed inline (the base probe's verdict is
`pre-existing`), the commit states `Repair-Origin: none`.
