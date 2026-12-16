---
release: patch
---

### Fixed

- A dispatched pickup the wrapper stopped at its deadline was counted as
  `interrupted` in the dispatcher's per-pass usage, so a pass that ran out
  its `pass_timeout` could not be told from one the host stopped. It is now
  counted as `timed-out`.
- A dispatched pickup could spend its whole deadline re-running the full
  gates after each small fix and end with no result. Its prompt now bounds
  validation: at most two full gate runs for each validation the
  repository's plan and the skill's workflow require, a failed run
  included, in the foreground, with the failing checks alone rerun between
  them and a clean `failed` carrying a `gates-failed` diagnosis once the
  retries make no progress. A pre-push hook's full run counts toward the
  two, never as the validation itself: a validation required before a
  commit or review still runs in full before it, with the hook run
  spending at most one of its runs. Where the pre-push hook may run the
  full gates, the pass makes no push before a required validation; the
  final push's hook runs after those validations, never as a substitute
  for one, and reserves one of that validation's two runs, so the pass
  runs the full gate command itself at most once before the final push
  and a failed first run leaves no second run to launch another hook. A
  failed final-push hook whose fix changes committed content runs the
  complete validation plan and every applicable `do_item.gates` approval
  on the repair before its commit, as the skill's commit step requires,
  then repeats the pre-PR review (a new validation with its own two runs)
  before another push; a fix that changes nothing committed, an
  unrelated failure, or a second final-hook failure stops without pushing
  again and records `failed`.
  Where retrying stops, the pass pushes committed work only when the
  repository does not require validation before every push and the
  pre-push hook will not run the full gates again. A fixed batch's
  per-member staged validation and its final whole-batch validation are
  required runs, never retries. Each run, targeted check and push whose
  pre-push hook may run the full gates has a timeout that ends before the
  deadline, and once two thirds of the deadline have passed it starts
  none that cannot finish and records `failed` with what remains. A
  pickup that records `gates-failed` is handed off with its diagnosis
  and never relaunched for a fresh allowance, through the immediate
  retry or the ordinary stall relaunch. `/jig:do-item`'s dispatched-pass
  rules and its push step state the same bound.
