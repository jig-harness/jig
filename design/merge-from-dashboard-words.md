# Merging from the dashboard: every state and its words

The [Relay prototype](prototypes/relay-dashboard/README.md#state-addresses-and-words)
decides the layout, headings and words. The
[design](merge-from-dashboard.md) decides the codes. This table joins them, so
the dashboard has words for everything the Hub can answer. A dot (·) marks
words the prototype does not show yet, written in its style. Names, commits
and dates are examples.

A pull request with a live [merge wish](../GLOSSARY.md#merge-wish) says
"Auto-merge on" in both lists, with the heading below it as the smaller text.
Its message starts with "Switched on by Kit until 27 Dec." for the switch or
"Requested by Kit." for a single press.

| Code | Heading | Message | Controls |
| --- | --- | --- | --- |
| **Nobody asked yet** | | | |
| `button: merge` | Ready | Merge check passed. · Without a check: "Checks and review passed." | Merge |
| `button: check-and-merge` | Needs a check | An agent will check this commit. If it passes, it merges automatically. | Check and merge |
| `button: merge`, `unavailable: protected-paths` | Protected files | Read the protected files before merging. | Merge; no switch |
| `button: none`, `whenReady: off` | Waiting | Waiting for, then the reasons below | Merge when ready · Off |
| `unavailable: needs-computer` | Protected files | Read the protected files before merging. | None, but the line "Use a computer to merge." |
| `unavailable: too-many-protected-paths` · | Protected files | Too many protected files to show here. Merge on GitHub. | Link |
| `unavailable: held` | On hold | A person must lift the hold before this can merge. · Held on GitHub: "Remove the hold label on GitHub first." | Lift hold, or the link |
| `unavailable: failed-check` | Problems found | Nothing merged. An agent will fix these problems. Check the next commit. Then the findings. · Without an agent: "Fix these problems, then check the next commit." | None |
| `unavailable: not-permitted` · | As the state above | You can follow this pull request. Merging needs permission. | None |
| `unavailable: no-merge-identity` · | Merge on GitHub | Merging through Jig is off for this repository. Merge this pull request on GitHub. | Link |
| `unavailable: pull-closed` · | Closed | Closed on GitHub. | None |
| **Stage of a wish** | | | |
| `waiting`, switch | Auto-merge on | Waiting for, then the reasons below | Merge when ready · On |
| `waiting`, single press | In line | Waiting for the previous merge. An agent will check this commit next. | Cancel merge |
| `waiting` with a host's reason | Held up | The reason in a short sentence and what to do, e.g. "A branch rule on GitHub is not met yet: a review, a check or an update from the base. Open the pull request on GitHub to see which." · A reason the page doesn't know names it and the host. | Cancel merge |
| `checking` | Checking | An agent is checking b3af109. If it passes, it merges automatically. | Cancel check, or the switch |
| `sending` · | In line | Next to merge. b3af109 is about to be sent. | Cancel merge, or the switch |
| `verifying` | Checking GitHub | The merge may have been sent. Checking GitHub. | None |
| `needs-person` · | Needs a person | GitHub's answer does not match this request. Merging into this repository is paused. | Link |
| `merged` | Merged | GitHub confirmed 9f8e7d6. | None |
| `ended` | Switch ended, Changed or Not merged | The end reason below | What is on offer now |
| **Waiting for** (heading Waiting or Auto-merge on) | | | |
| `evidence` | Checking again | The main branch changed. Waiting for fresh checks. · Otherwise: "Waiting for fresh facts from GitHub." Then what the Hub's last read could not see, where it says: "Jig could not read the checks and which branch rule on GitHub holds it back." | The switch, or the link |
| `checks` | | checks to finish; after a push, checks on the new commit | The switch |
| `check-failed` | | a failed check to be fixed; then the failed checks by name, where the Hub names them: "Failed checks: gates, lint." | The switch |
| `conflict` | | a conflict to be fixed | The switch |
| `threads` | | review | The switch |
| `findings` | | the reviewer’s severe findings to be answered; then each by severity and place, where the Hub names them: "Open findings: high at src/a.ts:12." | The switch |
| `approval` | | approval | The switch |
| `review` | | Jig’s reviewer to review this commit | The switch |
| `changes-requested` · | | requested changes | The switch |
| `jig-working` | | the agent to finish its change | The switch |
| `dependency` | | #412 to merge first | The switch |
| `earlier-merge` | In line | Waiting for the previous merge. | The switch or Cancel merge |
| `human-gate` | | a decision | The switch |
| `draft` · | | the draft to be marked ready | The switch |
| `behind-base` · | | an update from main | The switch |
| `merge-check` · | | an agent's check | The switch |
| `host` · | | a free host | The switch |
| `host-silent` | Report stale | Pine last reported 32 minutes ago. Wait for a new report. | The switch |
| `hold`, `stop` | On hold | A person must lift the hold before this can merge. | Lift hold |
| **Who acts next** (a line under the wait sentence, heading Waiting, Auto-merge on or Queued) | | | |
| a wait only a person settles | | A person acts next: then each act once, in the order of the waits: mark it ready, lift the hold, lift the stop, approve it, make the decision, update the branch, answer the requested changes, answer the review threads, answer the reviewer’s findings on GitHub, re-run the failed check or re-arm the drive, fix the conflict, and open the pull request on GitHub where Jig could not read which branch rule holds it back. While the agent works (`jig-working`), the requested changes, threads, findings, failed check and conflict are its own. | The switch |
| every wait settles by itself | | Nobody needs to act: this settles by itself. | The switch |
| a wait on another pull request (`dependency`) and no person's act, an agent's check (`merge-check`) nobody asked for yet, or any code the page does not know | | No line. | The switch |
| **Whose work and how long** (a line under the pull request; the list says "Outside Jig" beside it and "for 3h 5m" under Ready, and above the order "longest ready for 3h 5m") | | | |
| `openedOutside` | | This work was done outside Jig. | What is on offer now |
| ready, with `readySinceMs` | | Ready to merge for 3h 5m. | What is on offer now |
| **Refused at the press** (nothing recorded) | | | |
| `stale-revision` | Changed | Nothing merged. The commit changed from b3af109 to d71c06a. Review the new commit. Inside the confirmation: "This request changed. Close this window and review it again." | What is on offer now |
| `effect-forbidden` · | The state read again | This cannot merge from here, then the reason read again | What is on offer now |
| `exclusivity-held` · | The live wish | Kit already asked to merge this. | Those of that wish |
| `work-stopped` | On hold | A person must lift the hold before this can merge. | Lift hold |
| `already-consumed`, on cancelling · | Checking GitHub | Too late to cancel. The merge may have been sent. | None |
| `outside-scope`, `unauthorized`, `token-revoked`, `grant-stale` · | Not allowed | You can no longer merge here. Nothing merged. | None |
| `csrf-failed` · | Reload | This page is out of date. Reload it and try again. Nothing merged. | Reload |
| `not-found` · | Gone | This pull request is no longer tracked here. | Work |
| `rate-limited`, `hub-busy`, `recovery-paused` · | Try again soon | The Hub is busy. Nothing merged. | Try again |
| `invalid-request`, `key-reused`, `internal-defect`, any other · | Something went wrong | The Hub could not take this. Nothing merged. | Try again |
| No answer · | Checking the Hub | Checking whether the Hub got this. | None |
| Hub not reached | | Can't reach the Hub. Last update on 18 Dec 2026 at 14:05 UTC. Merge controls are off. | Disabled |
| **Why it ended** (Switch ended for the switch, Not merged for a single press; each starts "Nothing merged.") | | | |
| `withdrawn` | Switch ended | You switched off this request. | What is on offer now |
| `check-failed` | Switch ended | A required check failed. Then the checks failing in the current read, where the Hub names them: "Failing now: gates." | What is on offer now |
| `conflict` | Switch ended | This pull request has a merge conflict. | What is on offer now |
| `head-moved` | Changed | The commit changed from b3af109 to d71c06a. Review the new commit. | Merge when ready · Off |
| `pushed-by-other` | Switch ended | Kit pushed d71c06a. Review the new commit before switching on again. | Merge when ready · Off |
| `protected-paths` | Switch ended | This change now touches protected files. Read them before merging. On a phone: "Use a computer to merge." | Merge; none on a phone |
| `changes-requested` · | | Kit requested changes. | Merge when ready · Off |
| `hold`, `stop` · | On hold | Kit put this on hold. | Lift hold |
| `human-gate` · | | This now needs a decision. | Merge when ready · Off |
| `issue-closed` · | | The linked issue was closed. | What is on offer now |
| `pull-closed` · | Closed | Closed or merged on GitHub. | None |
| `base-changed` · | | It now merges into release, not main. Review it again. | What is on offer now |
| `made-draft` · | | Kit made this a draft. | Merge when ready · Off |
| `check-blocked` | Problems found | An agent will fix these problems. Check the next commit. | None |
| `check-unfinished` · | Needs a check | The agent could not finish its check. Try again. | Check and merge |
| `policy-changed` · | | This repository changed its merge rules. | What is on offer now |
| `access-ended` · | | Kit can no longer merge here. | What is on offer now |
| `time-limit` · | | The switch was on for 7 days. Single press: "This waited for an hour." | What is on offer now |
| `forge-refused` · | | GitHub refused the merge, then GitHub's message. | What is on offer now |
| `hub-restored` · | | The Hub was restored from a backup. Switch on again if you still want this. | What is on offer now |
