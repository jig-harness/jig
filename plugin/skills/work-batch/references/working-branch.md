# The working branch: which issue keys it may name

A tracker integration closes every issue key in a branch name when the pull
request merges, whatever the pull request's text says. A batch's branch may
therefore name only issues that are rows of its `Closes` table: a branch named
after another issue (the epic the workspace was opened from, or an issue the
batch has since dropped) closes that issue without its work being done.

## The check

Run it on the current branch, whoever named it, with the issue key of every
issue still in the batch:

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill work-batch branch-check --branch "<current branch>" --closes "<KEY>,<KEY>"
```

It reads every key of the configured tracker the name carries, wherever it
stands; a GitHub issue number counts only where `pull_requests.branch_name`
puts it.

| Exit | Meaning | Action |
|------|---------|--------|
| `0` | Every key the branch names is a row, or it names none | Keep the branch |
| `3` | It names a key that is not a row | Leave the branch, as below |
| any other | The check could not decide | **Stop the batch** and report the error; never continue on an unchecked branch |

Run it at each of these points, since the rows can change between them:

1. before the first commit;
2. after every trim, with the rows that remain;
3. immediately before the pull request is opened, with the keys of the table's
   rows.

## Leaving a refused branch

Take the name `do-item pr-plan branch` prints for the highest-priority issue
still in the batch. Before the first commit, create it from the printed base.
Once the batch has commits, create it from the current commit, so they come
along:

```bash
bun "<skill-dir>/../../shared/command.ts" --timeout-seconds 3600 -- git switch -c <printed-branch-name>
```

Check the new name too. When it is refused as well, the issue's title names
another issue: print the name again with a `--title` that leaves that key out.
Where the harness instructions forbid renaming or leaving the branch, stop the
batch and say why. Never open the pull request from a refused branch.
