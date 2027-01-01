# Compare test reports

**A quiet report is not proof that all tests still run or check the same things.**

- A test that moves to a renamed suite can be missed, and a healthy test can
  be reported as weakened. For example, two tests called `same` swap files as
  their parent suite is renamed. A new skip can go unreported. If both tests
  keep running with their original counts of four and one, the report can still
  show a drop from four to one.
- `%#` gives each data row a name based on its position. If `row 0` is for
  apple and `row 1` is for pear, deleting apple makes pear `row 0`. The report
  names `row 1` as gone, even though pear still runs.
- In a partial run, a moved test can become skipped without a finding if a new
  test takes its old full name. For example, `check` moves from `a.test.ts` to
  `b.test.ts` and skips there, while a new `check` runs in `a.test.ts` with the
  same assertion count. If only `a.test.ts` is common to both reports, the
  comparison can be quiet.
- Reports cannot tell that one test replaced another with the same full name
  and observations. For example, `check` in the same file and suite can switch
  from checking apples to checking pears and still report one passing assertion.
  Replacing `check` in suite `A` with an unrelated `check` in suite `B` of the
  same file is also quiet when the observations match. The comparison treats
  it as a suite move.
- A test called `check` in suite `A` and a top-level test named `check [A]`
  have different full names. Removing either prints the same `Gone · check [A]`
  row.

From the root of a pinned Jig checkout, run this command after both reports exist.

```sh
M14=modules/M14-testing-strategy
bun "$M14"/reference/test-changes/check-test-changes.ts \
  --base base.xml --head change.xml
```

- Supply the report from the exact base and the report from the tree the change tested.
  Use the same runner, environment and settings. The base's ordinary test run
  can save its JUnit report as an artifact for later comparisons.
- Repeat `--base` and `--head` for several reports in a run. Combine shards
  before comparing so a test can move between shards. Supply disjoint shard
  inventories. Repeated files and copies of the same XML text are rejected,
  ignoring whitespace around the document. Compare environments separately.
- By default the comparison names changes in files recorded by both runs,
  including files whose cases all skipped. Use `--full` when both reports cover
  the whole suite, so a deleted test file is also in scope. Pass `--base-root`
  and `--head-root` to strip different checkout prefixes from absolute paths.
  Relative roots start at the working directory. An absolute path outside its
  supplied root fails the comparison.
  If a report records paths through a symlink, spell the checkout root the same
  way in `--base-root` or `--head-root` as it appears in that report.
- The [runner mappings](../../mappings.md#show-which-tests-a-change-takes-away)
  explain where to get file paths and which reporters count assertions. Counts
  must be available on both versions of a case to compare them.

The program prints the scope and a table of changes by file. A failed
case on the base counts as having run. A previously skipped case does not
count as lost. Same-title cases match by full file, suite and class identity
first, then by suite and class across files, then by file, and finally by title
alone. A class that just repeats the file path gives no extra evidence of a
move. Each step keeps its matches and undecided candidates out of later steps.
When several assignments would give different matches, the table lists the
names and observations as **Undecided**. The columns group gone and new names
by file. A matched weakening or an undecided match is shown if either side
touches a file in scope.

When two rows have the same full name, a report also cannot tell which row
changed if their observations can be exchanged.

The program exits 0 after a comparison, including when it finds changes or
the partial selections have no common files. It exits 2 and names the reason
when it cannot compare, for example when a report is missing, empty, cut off,
malformed or lacks case identities. Reports must be UTF-8. A supplied
`tests` total must count the listed cases, including skipped and nested
cases. Reject [Bun's runner failure records](https://bun.com/docs/test/reporters#using-the-junit-reporter)
as incomplete inventories. Confirm that each runner completed the intended
selection before collecting its reports. The program cannot see files omitted
entirely from a partial report or judge what an assertion checks.
