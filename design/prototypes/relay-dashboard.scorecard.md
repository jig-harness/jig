# Relay dashboard · Merge review

This score applies to the [original merge study](https://github.com/jig-harness/jig/commit/908757968). The combined study adds account controls, themed pickers, long titles, queue navigation and keyboard previews. The measurements below describe the original build only. The [current kit](relay-dashboard/README.md) supersedes the original phone policy with one proposed Hub request flow on all devices. The dispatcher agent checks and merges, and the forge confirms the result. The viewer contract lacks this operation today.

The review used the standalone export built on `hub-1.0` base `57d7c32719f07cd7605ae0270bac13708825e448`. The [rubric](rubric.md) covered the proposed merge flow, including its Work rows and details. For the current source, build and acceptance requirements, use the [Relay dashboard kit](relay-dashboard/README.md). Live merge approval remains separate.

| Block | Result | Evidence |
|---|---|---|
| First question | pass | At 320 × 640 the overview shows the ready count and first pick. Each detail shows its state and available action above the bottom navigation. The branch order continues below the fold. |
| Above the fold | pass | At 1440 × 960 the suggested picks, selected change, evidence, action and impact counts fit. The dated outage banner appears before the controls. No horizontal overflow in the screenshot runs. |
| Keyboard | pass | Chrome at each width. Tab, Space, Enter and Escape exercised protected confirmation, switching both ways, lifting a hold, cancelling and entering preview. Focus returns to the request. [Demo](relay-dashboard/src/Demo.tsx) announces changes through a status region. |
| Contrast | pass | Both themes use the existing tokens and written states. Automated checks found no failing text pair. Sampling visible text against rendered backgrounds on the desktop gave minima of 5.09 to 1 in light and 6.77 to 1 in dark. See limits below. |
| Weight | pass | [Build](relay-dashboard/build.ts) still produces one offline file with Bun, React, Lucide and the bundled typeface. No added dependency. |
| Truth | pass | [Server requirements](relay-dashboard/README.md#what-the-server-would-need-to-do) cover authorization, fresh evidence, agent checks, queue, cancellation and confirmed results. Counts use the scoped rows. The [model tests](relay-dashboard/src/flow.test.ts) separate sending from GitHub’s answer. |
| Vocabulary | pass | The [state table](relay-dashboard/README.md#state-addresses-and-words) maps sample addresses to copy. “Auto-merge on” stays visible in Merge and Work until sending. Details identify the requester and distinguish checks from waiting. |
| Reshaping | pass | Branch order adds a numbered list. Findings replace actions. Protected files add a reading step. Preview removes merge controls. Empty removes the list and offline preserves dated rows. |
| Brand | pass | [Merge](relay-dashboard/src/Merge.tsx) keeps Relay’s type, palette, split view, rank markers, impact diagram and phone navigation. |
| Decisions argued | pass | [Sketches](relay-dashboard/README.md#two-sketches-for-merge) compare direct row buttons with a selected pane. [Choices](relay-dashboard/README.md#choices-and-open-decisions) cover preview, order, stopping, confirmation and layout. |
| Neutral data | pass | [Work samples](relay-dashboard/src/work.json), [proofs](relay-dashboard/src/mergeData.ts) and [actors](relay-dashboard/src/flow.ts) use invented records. |
| Scenarios | pass | Inspected the state menu scenes in Chrome 159 at 1440 × 960, 390 × 844 and 320 × 640, light and dark. Repeated the captures after layout changes. |

Bar outcome: pass

## Evidence and limits of the original review

The offline build, the prototype TypeScript check and the Bun suite passed. Browser checks also exercised a stale confirmation, an unsuccessful check, switching off auto-merge, a GitHub reply and the next request starting on the same branch. The second switch kept the same coordinates through that transition at 1440 px. Phone tests compared the vertical positions of successive taps.

The screenshot review used viewport captures and contact sheets. The automated accessibility scan covered selected rules, including contrast, labels, accessible names and nested controls. Some backgrounds, including gradients, were inconclusive for the scanner. The separate background samples covered the overview, queue, offline, protected dialog, switch on, Work and pull request details. They do not exhaust every hover, expanded panel, platform menu or pixel. No physical phone, screen reader, other browser, production permission, live update stream or GitHub request was tested. The timing and commit replies are fixtures. Inbox and Health were outside this review.
