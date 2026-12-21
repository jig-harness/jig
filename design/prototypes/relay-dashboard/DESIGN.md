# Relay dashboard design language

A person opening Relay needs to find the work that needs them, understand the
evidence and act on the right change. Keep the list easy to scan. Give the
selected item room for its full title, history, consequences and controls.

Use this guide for visual and interaction decisions. [Open the demo](README.md)
to try them. The linked components supply the exact styles and behavior.
The [implementation guide](IMPLEMENTATION.md) maps the study to live behavior.
The kit uses fictional records and simulates every write locally.

## Build a screen

1. Keep the Jig mark, navigation, command palette, dispatch scope and profile in
   the [shared shell](src/main.tsx). Put Account under the viewer's initials.
   A host filter changes what the person sees. Their access still comes from
   their signed-in identity.
2. Lead with the page title and a short scope or coverage line. Put counts
   that lead to another view next to the heading. Keep search, filters and
   ordering next to the list they change.
3. Give each row a primary link with a descriptive title. Let long titles
   wrap. Use the repository mark and name, then the pull request (PR) and
   issue numbers for context. Keep those links independently operable.
   [RepoIcon](src/RepoIcon.tsx) uses local art with empty alternative text.
   [ID](src/shared.tsx) renders plain text when a destination is missing.
4. Repeat the identity in the detail pane. State the current outcome and why
   it matters before asking for a decision. Use disclosures for secondary
   evidence such as file lists, dependencies and chart definitions.

## Color and type

Use the paired color properties in [base.css](src/base.css). The
[theme control](src/theme.tsx) offers System, Light and Dark. System follows
the device. Test both palettes, including focus, hover and disabled states.

| Property | Dark | Light | Role |
| --- | --- | --- | --- |
| `--bg` | `#08111c` | `#f4f8fa` | Page background. Dark mode adds a soft radial highlight. |
| `--panel` | `#0e1e2b` | `#ffffff` | Detail panes, inputs and menus |
| `--panel2` | `#142837` | `#ebf3f6` | Secondary surfaces and highlighted options |
| `--line` | `#273d50` | `#c8d7e0` | Dividers and quiet outlines |
| `--text` | `#f4f9ff` | `#102537` | Titles, values and body copy |
| `--muted` | `#a9bdce` | `#496173` | Labels, timestamps and supporting copy |
| `--mint` | `#81ffe0` | `#006855` | Primary action, current view, positive result |
| `--blue` | `#8acaff` | `#125e9d` | Keyboard row focus, information and progress |
| `--amber` | `#ffbf77` | `#914606` | Attention, stale reports and risk |
| `--red` | `#ff9e92` | `#af2c25` | Failure, urgency and destructive actions |

Pair color with a word, symbol or shape. A mint selection rail identifies
the open record. Only a status such as **Merged** establishes the outcome.
Use the paired foreground and background from `.btn.primary` for filled
actions. Record links have their own underlined blue treatment.

Set [Manrope](assets/font-LICENSE.txt) with tabular numerals so digits line up. Body text starts at
14px, weight 500, with 1.5 line height. Page titles start at 36px, weight 580,
and step down to 30px in the compact shell. The base section and subsection
sizes are 21px and 17px with 1.2 line height. Work uses 13px desktop rows
and 18px phone titles. Reserve `--mono` for identifiers, revisions,
keyboard hints and compact labels. Keep prose in the body face.

Use existing component dimensions. For example, [activity panels](src/activity.css)
use 16px between panels, 14px by 18px padding and a 13px radius. The
[Work detail](src/work.css) uses 21px padding and a 14px radius. Buttons and
inputs use 8px corners, pickers 9px and the palette 16px. Separate adjacent
rows with a single line. Reserve prominent shadows for overlays.

## Adapt to available space

The shell centers content within 1600px and uses 4% of viewport width on
each side. Each view changes layout when its own content needs room.
Widths below are inclusive, in pixels.

| At or below | What changes |
| --- | --- |
| 1050 | [Work](src/work.css) switches between list and detail. At 780 the row becomes a card with the report below the title and metrics. |
| 980 | [Activity](src/activity.css) folds into a disclosure. Stack charts on expansion. |
| 965 | [Merge](src/merge.css) opens details separately. At 650 [merge controls](src/controls.css) stack status below the title. |
| 920 | [Navigation](src/base.css) moves to the bottom. Keep the 54px header, 16px content gutters and bottom clearance for the 68px bar and device safe area. [Queue](src/queue.css) wraps rows into cards. |
| 820 | [Health](src/health.css) stacks sections with dividers. |
| 760 | [Inbox](src/inbox.css) opens the selected request separately. |

In side-by-side layouts, [detail panes](src/commands.css) stay 14px from
the top as the list moves and scroll independently. Inbox can have both a
bottom bar and a side pane. Keep both clear of the focused control.

## Choose a control

| Need | Use | Behavior |
| --- | --- | --- |
| Change a filter or setting | [Picker](src/Picker.tsx) and [picker styles](src/picker.css) | Show the current value and chevron. Open a floating list with a check beside the committed value. Arrow keys, Home, End and typing move the highlight. Enter or Space commits. Escape cancels. |
| Compare answers and consequences | [Inbox](src/Inbox.tsx) radio cards | Keep the explanations visible. Show the selected radio and an independent focus ring. Preview the answer before sending. |
| Leave a standing instruction | [Merge switch](src/MergeControl.tsx) | Label the effect and expose the on/off state. Show who enabled it, what is waiting and when cancellation is possible. |
| Find a destination | [Command palette](src/Commands.tsx) | Offer pages, work and queued issues. Show repository and identifiers with similar titles. Arrow keys highlight, Enter opens and Escape dismisses. |
| Confirm a consequential action | [Merge dialog](src/MergeControl.tsx) or [repository controls](src/RepoControls.tsx) | Name the target, explain the effect, provide Cancel and label the action with a verb. Keep the confirmation reachable on a short screen. |

For a new picker, supply a descriptive accessible name independently of the
current value. The component reads each option's label and value and keeps
focus on the trigger. Its menu uses the browser popover layer so a scrolling
pane or dialog cannot crop the options.

```tsx
<Picker aria-label="Repository" value={repo}
  onChange={(event) => filter(event.target.value)}>
  <option value="">All repositories</option>
  <option>core</option>
  <option>studio</option>
</Picker>
```

### Focus, selection and activation

- Put `data-command-row` on the primary link or button. On split views,
  expose the current row with `aria-current="true"`. Keep nested links and
  buttons in the normal tab order. Give icon-only buttons accessible names.
- With **j** and **k**, move through visible rows. Start from the current
  selection in a split view. Update the detail, return its scroll to the top
  and keep focus on the row. Preserve filters and avoid adding history entries.
  Moving focus never confirms an action.
- With only a list visible, keep the list open until Enter. Queue and Account
  also use focus-only movement. Use the 2px blue inset outline and subtle
  blue fill around the whole focused row. Preserve a visible focus outline on
  nested controls. Scroll the row clear of bottom navigation.
- Provide the header search button alongside **Ctrl+K**, **⌘K** and **?**.
  **/** targets list search when available. **g** shows destination keys.
  Respect typing, open dialogs and the letter-shortcut preference.
  See [shortcut handling](src/shortcuts.ts) and [row tests](src/rowNavigation.test.ts).
- Keep touch controls reachable without hover. The compact shell gives
  standard buttons a 44px minimum height. Provide buttons for drag operations.
  Test tab order, dismissal, return focus and keyboard-only completion.

## Write for uncertainty and consequence

Use concrete verbs and identify the affected work. Keep elapsed time,
active time and the age of the last observed event separate. Say **Last
report 32m ago** when that is all the evidence supports. A recent event
alone cannot establish that an agent is still running.

- **Missing evidence.** Omit unavailable priority and change-area columns
  when the entire list lacks them. Preserve reported zeroes and leave gaps
  in review history. Show the time window and coverage beside chart values.
  Use **partial** while pages are outstanding. [Activity](src/Activity.tsx)
  includes recent closures in visible epic counts. [Health](src/Health.tsx)
  uses sample history. Live history and per-item model, account and contact
  fields require suitable authorized reports.
- **Pending results.** Distinguish submitting, sent and verified. An Inbox
  receipt can say **Answer sent** while the station's response is pending.
  The demo preselects a sample answer. Live delivery requires an explicit
  choice. Keep **Checking GitHub** visible for an uncertain merge until the
  outcome is verified.
- **Local changes.** [Queue](src/Queue.tsx) previews a possible order. Exit
  discards it and scheduling stays unchanged. Removing a repository from
  a personal list leaves access and pickup settings intact. Offer Undo
  where the prior state can be restored.
- **Authority.** Recheck the actor, permission, commit and target before
  a live merge. Invalidate confirmation when the target changes. A hold
  release only clears that obstacle.
- **One merge flow.** Keep confirmation, evidence and actions consistent
  in the phone detail screen and desktop pane. Explain that the Hub routes
  a request and the dispatcher agent checks the target before merging.
  A receipt means the request was recorded. Reserve **Merged** for a
  result verified by the forge. This proposal supersedes the phone
  restriction in the historical [Stage 3 review](stage-3-review.md).
  The [implementation guide](IMPLEMENTATION.md) explains the missing
  viewer operation and when to withhold live controls.

## Review a change

Open the offline page in both themes. Try the following with the keyboard
and with touch. Check 320px and 390px phones, a 1440px desktop and widths
on either side of the affected layout transition.

| Start | Exercise | Look for |
| --- | --- | --- |
| `#work` | Move to a long title with **j**, then filter to **studio**. | The entire focused row stays readable. Missing priority and area labels disappear. |
| `#work` | Expand Activity and choose **Data import**. | Loaded children are marked partial. A stale host has a reporting age. |
| `#merge/83?state=protected` | Open Merge and inspect the protected files. | Confirmation waits for acknowledgement. Escape dismisses the dialog. |
| `#inbox/46` | Preview a reply and simulate the receipt. | Sending the answer and observing the outcome remain distinct. |
| `#queue` | Filter, preview, move a row with buttons and exit. | The visible order returns to the chosen sort. |
| `#account` | Remove a repository from the list and undo. | The restored row keeps its pickup preference. |
