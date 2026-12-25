# Relay dashboard kit for Hub and Dispatch

This directory is the **authoritative offline design reference** for the Hub and standalone Dispatch dashboards. It supersedes earlier Relay kits, screenshots and separate merge studies. The [editable source and fixtures](src/) define the interactions. Rebuild the demo after every change.

| Start here | Use it to |
|---|---|
| [Open the demo](#open-the-demo) | Try the same dashboard on a desktop or phone. |
| [Keyboard navigation](#navigate-with-the-keyboard) | Jump to pages, search for work and inspect adjacent records. |
| [Dashboard walkthrough](#walk-through-the-decisions) · [Account](#explore-account) · [Merge scenarios](#try-a-merge) | Exercise the sample data, including incomplete reports and a simulated outage. |
| [Design system and language](DESIGN.md) | Apply the layout, visual vocabulary, interaction patterns and wording. |
| [Implementation guide](IMPLEMENTATION.md) | Map the study to live reads, permissions, action evidence and acceptance checks. |

The [product design](../../dispatch-dashboard.md) describes the running dashboard. The [Stage 3 review](stage-3-review.md) is a historical snapshot. This kit supersedes its desktop-only merge interaction. The same request flow applies on phones and desktops. The viewer contract's merge operations (`OP-VIEW-16` to `OP-VIEW-18`) are built, and the demo still simulates this request locally. No new permissions are implied.

## Open the demo

From the repository root, use the Bun version pinned in [package.json](../../../package.json).

```sh
bun install --frozen-lockfile
bun design/prototypes/relay-dashboard/build.ts
```

Open `design/prototypes/relay-dashboard/dist/index.html` in a browser. That single file works offline. Every repository, issue, pull request (PR), decision and metric is fictional. Links open sample records inside the demo. Authentication, dispatch actions and merges are local simulations. No live requests are sent.

To check the prototype from the repository root, run

```sh
bun x tsc --noEmit -p design/prototypes/relay-dashboard
bun test ./design/prototypes/relay-dashboard/src
```

## Navigate with the keyboard

Open the command palette with **Ctrl+K**, **⌘K**, **?** or the search button in the header.
Search for a page, Work or Queue title, issue number or pull request number. Use the arrow keys
to choose a result, Enter to open it and Escape to dismiss the palette.

- Press **g** then **w**, **m**, **i**, **q**, **h** or **a** to jump to Work, Merge, Inbox, Queue, Health or Account.
- Press **j** or **k** to focus the next or previous visible row. In the side-by-side layouts for Work, Merge and Inbox, the detail pane follows keyboard navigation. Queue and Account move focus only. On narrow screens the list stays open until you press Enter to follow a link.
- Press **/** to search the current list or open the palette where there is no search field.
- Press **Escape** to leave search or a detail view. Letter shortcuts pause while typing and can be turned off in the palette.

## Walk through the decisions

- **Work** opens with one priority queue across [dispatchers](../../../GLOSSARY.md). Filter by host when a machine needs attention. Open **PR #184** and inspect rounds 18 and 20. The columns count new comments. The line shows unresolved threads where sampled. Missing evidence leaves a gap. A build failure and a conflict can overlap. Expand the change areas to see work that spans several parts of a repository.
- **Merge** makes ready work easy to act on. Open `index.html?theme=dark#merge/83`, then `index.html?theme=light#merge/88`. Compare what each pick would release. Open **Preview first** for a hypothetical outcome. **Move first** changes the local order there and **Reset** restores the suggestion. The preview stays in Merge. Work details reflect the suggested order until reset, sign-out or reload.
- **Inbox** keeps requests for a human decision visible independently of the queue. Open `#inbox/46`, follow the linked work, preview a reply and simulate the station's receipt. Sending a choice and seeing it acted on are separate events.
- **Queue** shows issues marked queued. Filter by repository, claim or dependency and sort by priority or update time. Choose **Preview order** and drag the handles or use the move buttons. Exit or change dispatch scope to discard the preview. It never sets pickup order.
- **Health** shows outcomes and resource use. Change the range and the host filter. Pine has a stale report, so the combined view flags partial coverage. Occupancy measures time using agent slots.

On Work, compare attempt outcomes and slot use over the last 24 hours.
Switch epics to see how partial results affect the visible counts. On a
phone, expand **Activity & epic progress** to reveal the charts.

Work rows and details show a sample model, account alias, active time and
last contact. Active time excludes waits. Last contact shows an observed
event and its age at the sample snapshot. It cannot establish that an agent
is running. These proposed fields need authorized item reports before
live use. The current viewer contract does not guarantee them.

Try desktop and phone widths, including 390 and 320 pixels. The phone moves navigation to the bottom. The profile menu under your initials offers System, Light and Dark. System follows device changes. Browser storage retains a preference where supported. The optional theme query overrides it for that visit.

## Explore Account

Open the initials in the header to change appearance, visit **Account** or
sign out. Choose a sample sign-in method to return. Open
`index.html?auth=managed` to see the organization-managed session. All
sign-ins use fictional identities. This demo embeds its data and provides
no access control.

- **Session and access** shows the viewer’s identity. The accounts listed on Work rows belong to agents.
- **Personal accounts** simulates adding, reconnecting and removing AI accounts. No provider receives a request.
- **Repositories** lets you search by owner and name. Open a repository to preview pausing new pickups for yourself. Existing work continues. Removing a repository from your list preserves its pickup setting and access. Use **Undo** or restore it from **Removed**. Sign-out or reload resets these changes.

On Work, filter by **studio** to see a repository without priorities or change
areas. Compare it with the mixed list. Missing line counts stay blank and
reported zeroes remain visible. Repository icons are local examples.
Use a browser with HTML popover support for the pickers.

## Two sketches for Merge

These sketches explain the choice of a single action pane. The [working demo](#try-a-merge) uses the second layout.

**1 · Act in the list**

```text
Ready now
  #201  Migrate permissions    b3af109 → main     [Merge]
  #202  Scope team invites     ea60b74 → main     [Merge]
Waiting
  #415  Retry the export       checks, #412       (on)
  ▸ Show suggested order and preview
```

**2 · Choose on the left, act on the right**

```text
Suggested order                     │ Recommended first
  1  Migrate permissions    Ready   │ Migrate permissions  #201
  2  Scope team invites     Unchecked│ b3af109 → main · 4 files
                                    │ Check passed         [Merge]
Also tracking                       │ ────────────────────────────
     Retry the export       On      │ ▸ Preview first
                                    │ What would change
```

The list saves a tap when moving quickly. It also lines up identical targets beside different changes and puts the evidence behind another tap. The prototype uses the second. One place to act keeps the title, commit and consequences together. Relay already shows the selection as a separate page on a phone. A separate preview view keeps the merge control out of the simulation.

## Try a merge

Open `dist/index.html#merge`. You are Maya Chen. Kit also looks after these pull requests. The **Demo only** menu loads a fresh sample. Its label names the starting scene. It also offers events for a running example. Reloading starts over. Normal navigation keeps the same requests in memory.

- Start with **PR #201**. **Merge** opens one confirmation. Compare the title, commit, branch and file count. Cancel with Escape or confirm. Watch **Checking GitHub** turn into **Merged** only after the simulated reply. Try again with **Demo only · Simulate a new commit** checked. The old request is refused.
- Pick **Needs a check**. Choose **Merge**, then **Request merge**. Cancel while the agent checks, let it pass, or choose **Fail check on #201** in the demo menu. For more time to inspect the controls, open **Agent checking**. That sample waits for **Run demo** or a failed check.
- Pick **Switch off** and choose **Merge when ready** and confirm with **Switch on**. The row now says **Auto-merge on**. Follow the same request in Work, in its details and at **PR #201**. Return to Merge and choose **Approve #412** in the demo menu. Watch #412 go first. Switch off before sending to withdraw the request.
- Pick **Branch order**, then **Run demo**. Select #203 while #201 is checking. Its switch stays in place when #201 finishes. Choose **Sent** to inspect an unanswered request indefinitely. **Run demo** supplies the reply.
- Pick **Now protected**. Open **Merge** and try confirming before marking the files read. **On hold** offers a different action. Lifting a hold only removes that obstacle.
- Try **Switch on**, **Agent checking** and **Protected files** on a phone and a desktop. The same target, evidence and choices should appear in both layouts.

Watch **Hub received request**, **Dispatcher assigned** and **Agent checking** before **Checking GitHub**. A dependency waits for the earlier merge. A pending human decision stays pending. The [demo clock](src/Demo.tsx) illustrates these transitions with sample delays.

### State addresses and words

Append the fragment to `dist/index.html`. Relay uses the issue number on Merge and Work. Issue 83 is pull request #201. The same example opens at `#work/83?state=enabled` and `#pr/201?state=enabled`. Each example below gives the detail text for the starting scene. A request you start names Maya Chen.

| Address | Heading and message | Action |
|---|---|---|
| `#merge?state=overview` | Ready to merge · Choose a pull request to see what would change. | Select a title |
| `#merge/83?state=ready` | Ready · An agent will recheck this commit before merging. | Merge |
| `#merge/83?state=unchecked` | Needs a check · An agent will check this commit. If it passes, it merges automatically. | Merge |
| `#merge/83?state=hub` | Hub received request · The Hub received a request for b3af109. Waiting for the dispatcher. | Cancel request |
| `#merge/83?state=dispatch` | Dispatcher assigned · The dispatcher assigned an agent to check b3af109. | Cancel request |
| `#merge/83?state=checking` | Agent checking · An agent is checking b3af109. If it passes, it merges automatically. Requested by Kit. | Cancel check |
| `#merge/83?state=findings` | Problems found · Nothing merged. An agent will fix these problems. Check the next commit. • Guests can edit roles. • Removed users keep access. | None |
| `#merge/83?state=waiting` | Waiting · Waiting for checks to finish and #412 to merge first. | Merge when ready · Off |
| `#merge/83?state=enabled` | Auto-merge on · Switched on by Kit. Waiting for checks to finish and #412 to merge first. | Merge when ready · On |
| `#merge/83?state=pushed` | Switch ended · Kit pushed d71c06a. Nothing merged. Review the new commit before switching on again. | Merge when ready · Off |
| `#merge/83?state=restricted` | Switch ended · This change now touches protected files. Read them before merging. | Merge |
| `#merge/83?state=protected` | Protected files · Read the protected files before merging. | Merge |
| `#merge/83?state=hold` | On hold · A person must lift the hold before this can merge. | Lift hold |
| `#merge/83?state=unknown` | Checking GitHub · Waiting for GitHub to confirm whether the commit merged. | None |
| `#merge/83?state=merged` | Merged · GitHub confirmed 9f8e7d6. Requested by Kit. | None |
| `#merge/83?state=changed` | Changed · Nothing merged. The commit changed from b3af109 to d71c06a. Review the new commit. | Merge when ready · Off |
| `#merge/83?state=queue` | Agent checking · An agent is checking b3af109. If it passes, it merges automatically. Switched on by Kit. · One at a time into main | Merge when ready · On |
| `#merge/88?state=queue` | In line · Switched on by Maya Chen. Waiting for the previous merge. An agent will check this commit next. | Merge when ready · On |
| `#merge/88?state=merged` | Checking again · The main branch changed. Waiting for fresh checks. The list still says Auto-merge on while this detail names the recheck. | None on this protected change |
| `#merge/92` | Report stale · Pine last reported 32 minutes ago. Wait for a new report. | None |
| `#merge?state=empty` | Nothing to merge · No pull requests are ready. Follow their progress in Work. | Work |
| `#merge?state=offline` | Can’t reach the Hub. Last update on 18 Dec 2026 at 14:05 UTC. Merge controls are off. | Disabled |
| `#merge/83?preview=first` | Simulated outcome · Preview only. Nothing will be sent. | Exit preview |

**Confirmation.** “Demo · core · Pull request #201”, “Request merge?” or “Merge when ready?”, the full title, “b3af109 into main · 4 files”. Choose **Cancel**, **Request merge** or **Switch on**. Protected changes add “Protected files”, `roles.ts`, `policy.ts` and “I’ve read these files”. Use **Cancel request** before checking or **Cancel check** while the agent is checking.

**Who acts.** On either device, the viewer asks the Hub to route a merge request to the responsible dispatcher. Its agent checks permission and the current change, then merges only if those checks pass. The dashboard shows **Merged** only after the forge confirms the result.

### Choices and open decisions

- **One place to act.** The suggested order answers what to look at first. The numbered list under **One at a time into main** answers what will actually run. A separate **Preview first** link takes the action out of the pane. Only there can **Move first** or **Reset** change the local suggestion. A preview never marks a row merged.
- **A visible promise.** “Auto-merge on” appears in both lists whenever no further press is needed, including a one-time check that will merge on success. Merge adds “Checking” or “In line” when applicable. Details distinguish a switch from a single request. After sending, the uncertainty matters more than who armed it. No retry appears.
- **Stable targets.** Counts and row text update immediately. The list keeps its slots until you leave Merge and return. A deliberate reorder takes effect immediately. The switch sits above the changing branch order. The phone compares the next button with the last tap and moves the dialog out of its way. A short viewport may need the actions above the text. Closing a confirmation focuses the request’s status, which survives the loss of the original button.
- **One decision.** A passing agent check may merge without the person returning. Ask once before starting it. Confirm a switch once before automatic merging starts. The same decision applies at every screen width. A protected file needs a separate acknowledgement in the same confirmation. A hold and a stop share one example because both require a person to release them. Neither release sends a merge.
- **One request flow.** The phone uses a separate detail screen. The desktop uses a pane. Both send the same intent and show the same outcome. The owner also needs to decide who may lift a hold, how long a switch lasts and which agent pushes can keep it on. The examples use one target, `main`, and one fictional file policy per scene.

### What the server would need to do

The [demo model](src/flow.ts) and [clock](src/Demo.tsx) simulate events. The live Hub would need to supply the source commit, target, file count, protected paths, check results, holds, dependencies, actor and last successful refresh. Check the signed-in person’s permission and all of those facts again before sending. Bind the request to that viewer and exact target. Keep the merge credential with the dispatcher. Refuse a changed commit and show the difference. End the switch on another person’s push or newly protected files.

Run one merge per repository and branch. Keep a sent request in front until GitHub confirms the result. Among waiting requests that can proceed, take single presses first and then switches in order. Recheck against the new branch after each result. Record cancellations, check findings, who asked and the confirmed merge commit. Supply the actual protected changes for reading. Route findings to a repair round. Recover pending requests after reconnect without sending twice. The prototype only lists paths and simulates these outcomes in memory.

## Implementation handoff

Use the [implementation guide](IMPLEMENTATION.md) for product integration. Keep [Work](src/Work.tsx), [Merge](src/Merge.tsx) and [pull request details](src/main.tsx) on one revision of the same evidence. Distinguish the [suggested review order](src/mergeData.ts), the [branch order for merge requests](src/flow.ts) and the [local Queue preview](src/Queue.tsx). Only the branch order describes which simulated merge runs next.

## Design review and assets

The [historical scorecard](../relay-dashboard.scorecard.md) records the original merge study’s review scope. Real-device usability, keyboard and contrast coverage, viewer permissions and deployment still need separate acceptance.

The Jig symbol and wordmark retain the [existing vector paths](../../../website/src/components/Logo.astro) with theme-specific ink and accent. The build uses the [site favicon](../../../website/public/favicon.svg). Jig's trademark policy applies. [Manrope](assets/font-LICENSE.txt) is included under the Open Font License. Notices for the bundled React packages, Scheduler and Lucide are in [assets](assets/) and embedded in the demo.
