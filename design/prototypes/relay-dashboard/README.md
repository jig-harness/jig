# Hub and Dispatch dashboards · Relay

**Approved Relay prototype with a proposed merge flow.** Use this as the visual and interaction reference for the next Hub and standalone Dispatch dashboards. The editable [source](src/) and its fixtures are the reference. The build reproduces an offline demo. The [current dashboard design](../../dispatch-dashboard.md) still describes the product. Implementation and release are separate work.

For the hosted dashboard, use the [Stage 3 review and design brief](stage-3-review.md)
to map these screens to the viewer feed and distinguish demonstration data
from the evidence required for an action.

## Open the demo

From the repository root, use the Bun version pinned in [package.json](../../../package.json).

```sh
bun install --frozen-lockfile
bun design/prototypes/relay-dashboard/build.ts
```

Open `design/prototypes/relay-dashboard/dist/index.html` in a browser. That single file works offline. Every repository, issue, pull request (PR), decision and metric is fictional. Links open sample records inside the demo. No authentication, live commands, submissions or merges take place.

To check the prototype from the repository root, run

```sh
bun x tsc --noEmit -p design/prototypes/relay-dashboard
bun test ./design/prototypes/relay-dashboard/src
```

## Walk through the decisions

- **Work** opens with one priority queue across [dispatchers](../../../GLOSSARY.md). Filter by host when a machine needs attention. Open **Account schema** and inspect rounds 18 and 20. The columns count new comments. The line shows unresolved threads where sampled. Missing evidence leaves a gap. A build failure and a conflict can overlap. Expand the change areas to see work that spans several parts of a repository.
- **Merge** makes ready work easy to act on. Open `index.html?theme=dark#merge/83`, then `index.html?theme=light#merge/88`. Compare what each pick would release. Open **Preview first** for a hypothetical outcome. **Move first** changes the local order there and **Reset** restores the suggestion. The preview lasts within Merge. The order also appears on Work details until reload.
- **Inbox** keeps requests for a human decision visible independently of the queue. Open `#inbox/46`, follow the linked work, preview a reply and simulate the station's receipt. Sending a choice and seeing it acted on are separate events.
- **Health** shows outcomes and resource use. Change the range and the host filter. Pine has a stale report, so the combined view flags partial coverage. Occupancy measures time using agent slots.

Try desktop and phone widths, including 390 and 320 pixels. The phone moves navigation to the bottom. The upper-right theme control offers System, Light and Dark. System follows device changes. Browser storage retains a preference where supported. The optional theme query overrides it for that visit.

## Two sketches for Merge

**1 · Act in the list**

```text
Ready now
  #201  Migrate permissions    b3af109 → main     [Merge]
  #202  Scope team invites     ea60b74 → main     [Check and merge]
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

Open `dist/index.html#merge`. You are River. Kit also looks after these pull requests. The **Demo only** menu loads a fresh sample. Its label names the starting scene. It also offers events for a running example. Reloading starts over. Normal navigation keeps the same requests in memory.

- Start with **Migrate permissions**. **Merge** opens one confirmation. Compare the title, commit, branch and file count. Cancel with Escape or confirm. Watch **Checking GitHub** turn into **Merged** only after the simulated reply. Try again with **Demo only · Simulate a new commit** checked. The old request is refused.
- Pick **Needs a check**. Confirm **Check and merge**. Cancel while the agent checks, let it pass, or choose **Fail check on #201** under **Demo events**. For more time to inspect the controls, open **Checking**. That sample waits for **Run demo** or a failed check.
- Pick **Switch off** and turn on **Merge when ready**. The row now says **Auto-merge on**. Follow the same request in Work, in its details and at **PR #201**. Return to Merge and choose **Approve #412** in the demo menu. Watch #412 go first. Switch off before sending to withdraw the request.
- Pick **Branch order**, then **Run demo**. Select #203 while #201 is checking. Its switch stays in place when #201 finishes. Choose **Sent** to inspect an unanswered request indefinitely. **Run demo** supplies the reply.
- Pick **Now protected**. Open **Merge** and try confirming before marking the files read. **On hold** offers a different action. Lifting a hold only removes that obstacle.
- At phone widths, merging works as on a computer. Only **Protected files** and **Now protected** differ. Switch between **Phone A** and **Phone B** beside the state menu to compare them, or append `&phone=B` to a state address.

In this demo an active check takes seven seconds. The simulated reply takes another three and a half seconds. The same seven-second timer stands in for outstanding checks or approvals on switched requests. A dependency waits for the earlier merge. A pending human decision stays pending. No time in this demo is a service promise.

### State addresses and words

Append the fragment to `dist/index.html`. Relay uses the issue number on Merge and Work. Issue 83 is pull request #201. The same example opens at `#work/83?state=enabled` and `#pr/201?state=enabled`. Each example below gives the detail text for the starting scene. A request you start names River.

| Address | Heading and message | Desktop action |
|---|---|---|
| `#merge?state=overview` | Ready to merge · Choose a pull request to see what would change. | Select a title |
| `#merge/83?state=ready` | Ready · Merge check passed. | Merge |
| `#merge/83?state=unchecked` | Needs a check · An agent will check this commit. If it passes, it merges automatically. | Check and merge |
| `#merge/83?state=checking` | Checking · An agent is checking b3af109. If it passes, it merges automatically. Requested by Kit. | Cancel check |
| `#merge/83?state=findings` | Problems found · Nothing merged. An agent will fix these problems. Check the next commit. • Guests can edit roles. • Removed users keep access. | None |
| `#merge/83?state=waiting` | Waiting · Waiting for checks to finish and #412 to merge first. | Merge when ready · Off |
| `#merge/83?state=enabled` | Auto-merge on · Switched on by Kit. Waiting for checks to finish and #412 to merge first. | Merge when ready · On |
| `#merge/83?state=pushed` | Switch ended · Kit pushed d71c06a. Nothing merged. Review the new commit before switching on again. | Merge when ready · Off |
| `#merge/83?state=restricted` | Switch ended · This change now touches protected files. Read them before merging. | Merge |
| `#merge/83?state=protected` | Protected files · Read the protected files before merging. | Merge |
| `#merge/83?state=hold` | On hold · A person must lift the hold before this can merge. | Lift hold |
| `#merge/83?state=unknown` | Checking GitHub · The merge may have been sent. Checking GitHub. | None |
| `#merge/83?state=merged` | Merged · GitHub confirmed 9f8e7d6. Requested by Kit. | None |
| `#merge/83?state=changed` | Changed · Nothing merged. The commit changed from b3af109 to d71c06a. Review the new commit. | Merge when ready · Off |
| `#merge/83?state=queue` | Checking · An agent is checking b3af109. If it passes, it merges automatically. Switched on by Kit. · One at a time into main | Merge when ready · On |
| `#merge/88?state=queue` | In line · Switched on by River. Waiting for the previous merge. An agent will check this commit next. | Merge when ready · On |
| `#merge/88?state=merged` | Checking again · The main branch changed. Waiting for fresh checks. | None on this protected change |
| `#merge/92` | Report stale · Pine last reported 32 minutes ago. Wait for a new report. | None |
| `#merge?state=empty` | Nothing to merge · No pull requests are ready. Follow their progress in Work. | Work |
| `#merge?state=offline` | Can’t reach the Hub. Last update on 18 Dec 2026 at 14:05 UTC. Merge controls are off. | Disabled |
| `#merge/83?preview=first` | Simulated outcome · Preview only. Nothing will be sent. | Exit preview |

**Confirmation.** “core · Pull request #201”, “Merge?” or “Check and merge?”, “Migrate permissions”, “b3af109 into main · 4 files”. **Cancel** or repeat the named action. Protected changes add “Protected files”, `roles.ts`, `policy.ts` and “I’ve read these files”. A queued single request offers “Cancel merge”. A cancelled check returns to “Needs a check”.

**On a phone** the button, the confirmation, the switch and **Lift hold** are those of a computer. Protected files are the exception. **Phone A** has no device unlock and says “Use a computer to merge.” **Phone B** shows the later step with one: “Continue to unlock”, “Unlock your phone”, “Use your fingerprint, face or passkey to allow this request.” and “Simulate unlock”.

### Choices and open decisions

- **One place to act.** The suggested order answers what to look at first. The numbered list under **One at a time into main** answers what will actually run. A separate **Preview first** link takes the action out of the pane. Only there can **Move first** or **Reset** change the local suggestion. A preview never marks a row merged.
- **A visible promise.** “Auto-merge on” appears in both lists whenever no further press is needed, including a one-time check that will merge on success. Merge adds “Checking” or “In line” when applicable. Details distinguish a switch from a single request. After sending, the uncertainty matters more than who armed it. No retry appears.
- **Stable targets.** Counts and row text update immediately. The list keeps its slots until you leave Merge and return. A deliberate reorder takes effect immediately. The switch sits above the changing branch order. The phone compares the next button with the last tap and moves the dialog out of its way. A short viewport may need the actions above the text. Closing a confirmation focuses the request’s status, which survives the loss of the original button.
- **One decision.** A passing agent check may merge without the person returning. Ask once before starting it. A switch already expresses that choice. On desktop it takes effect immediately. A protected file needs a separate acknowledgement in the same confirmation. A hold and a stop share one example because both require a person to release them. Neither release sends a merge.
- **Merging from a phone is allowed.** The press is a request and the owner’s host checks everything again before it merges. Protected files need a computer (A) until the Hub can verify a device unlock (B). Width only switches the prototype layout and is not proof of a device. [Merging from the dashboard](../../merge-from-dashboard.md) decides who may lift a hold, how long a switch lasts and which agent pushes keep it on. [Its table](../../merge-from-dashboard-words.md) adds words for the states this demo does not show. The examples use one target, `main`, and one fictional file policy per scene.

### What the server would need to do

The [demo model](src/flow.ts) and [clock](src/Demo.tsx) simulate events. The live Hub would need to supply the source commit, target, file count, protected paths, check results, holds, dependencies, actor and last successful refresh. Check the signed-in person’s permission and all of those facts again before sending. Bind any phone unlock to this request. Refuse a changed commit and show the difference. End the switch on another person’s push or newly protected files.

Run one merge per repository and branch. Keep a sent request in front until GitHub confirms the result. Among waiting requests that can proceed, take single presses first and then switches in order. Recheck against the new branch after each result. Record cancellations, check findings, who asked and the confirmed merge commit. Supply the actual protected changes for reading. Route findings to a repair round. Recover pending requests after reconnect without sending twice. The prototype only lists paths and simulates these outcomes in memory.

## Implementation handoff

The ranking suggests merging heavier work first so smaller changes can absorb any resulting conflicts. It compares issue priority, the number of pickups waiting for that merge, lines touching high-risk areas, total changed lines, then time ready. Each file counts once even when several sensitive areas cover it. Repository and issue settle ties. The [tests](src/mergeData.test.ts) capture the proposal. Shared files suggest where to recheck. Only fresh evidence can establish a conflict.

| Prototype | Integration points at the time (historical, pinned to the last commit that has them) | What implementation needs |
|---|---|---|
| [Shell](src/main.tsx) and [theme](src/theme.tsx) | [Dashboard app](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/app.tsx), [local view](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/local-view.ts) | Preserve standalone operation, routing, refresh and administrative views. Treat the host selector as a display filter. |
| [Work model](src/model.ts) and [links](src/shared.tsx) | [Snapshot contract](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/dashboard-contract.ts), [link resolvers](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/links.ts) | Use scoped snapshots and real forge and tracker links. Render plain identifiers where links are unavailable. |
| [Work](src/Work.tsx) | [Work](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/work.tsx), [runs](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/work-runs.tsx), [PR details](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/pr.tsx) | Record comments and the first observed unresolved count per round, revision, freshness, gaps, change areas and activity intervals. Silence cannot establish zero comments or a stall. |
| [Merge](src/Merge.tsx) and [ranking](src/mergeData.ts) | [Merge](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/merge.tsx), [ready records](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/merge-view.ts) | Recheck the exact head, base and evidence after updates. Other PRs targeting the same repository and base need fresh checks after a merge. Count a pickup only when explicit evidence ties its wait to this merge. `LineReady.unblocks` concerns serialized PRs. |
| [Inbox](src/Inbox.tsx) | [Questions](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/question-group-card.tsx), [confirmation](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/confirmation.ts), [send status](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/send-watch.ts) | Use durable question identifiers, option versions, receiver, authenticated actor, evidence and outcomes. Preserve permissions and confirmation requirements. |
| [Health](src/Health.tsx) and [history](src/healthData.ts) | [Capacity](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/capacity.tsx), [Hub health](https://github.com/jig-harness/jig/blob/13e3426ca6bbb73a7935b14c41968604440ceb10/dashboard/src/hub-health.tsx) | Exclude stale capacity, deduplicate merges by repository and PR, and pool cycle-time samples before taking a median. Respect owner visibility for machine and fleet resources. |

Sample numbers are unique for navigation. Live data needs viewer scope, repository, work identity and exact head. Apply grants before sending records or aggregate counts. Use existing governed data sources and avoid a live request per row. A merge ends a dependency wait. Other eligibility checks still apply. A person's unconditional pickup hold stays until explicitly released. A person-chosen wait on a merge ends when the dispatcher observes that merge. Ranking grants no authority to merge. A future GitHub App approval flow would need separate authorization, revision binding, refresh, confirmation and auditing.

## Design review and assets

The [scorecard](../relay-dashboard.scorecard.md) records the review scope. Real-device usability, keyboard and contrast coverage, viewer permissions and deployment still need separate acceptance.

The Jig symbol and wordmark retain the [existing vector paths](../../../website/src/components/Logo.astro) with theme-specific ink and accent. The build uses the [site favicon](../../../website/public/favicon.svg). Jig's trademark policy applies. [Manrope](assets/font-LICENSE.txt) is included under the Open Font License. Notices for the bundled React packages, Scheduler and Lucide are in [assets](assets/) and embedded in the demo.
