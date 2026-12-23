# resolve-conflicts: a revert's Repair-Origin statement

A revert is a repair change: it states which change introduced the defect it
repairs, in one `Repair-Origin` commit trailer, read from history alone
without a call to the forge.

For a revert, the change that introduced the defect is the reverted change:
add `Repair-Origin: <commit> (reverted change)` naming the reverted commit,
or `Repair-Origin: #<PR> (reverted change)` naming its pull request. One
change carries exactly one statement. When the origin cannot be established,
`Repair-Origin: unknown` is always acceptable; a guessed origin is worse
than `unknown`, so never guess. After `check-resolution --commit-message`
writes `conflict-message.txt` and before `git commit` in Step 7, append a
blank line followed by the trailer as the final trailer block (after the
`Conflicts resolved:` section and after any dependency-install note).
