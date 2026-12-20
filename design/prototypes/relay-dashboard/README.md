# Hub and Dispatch dashboards · Relay

**Approved prototype.** Use this as the visual and interaction reference for the next Hub and standalone Dispatch dashboards. The editable [source](src/) and its fixtures are the reference. The build reproduces an offline demo. The [current dashboard design](../../dispatch-dashboard.md) still describes the product. Implementation and release are separate work.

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

## Navigate with the keyboard

Open the command palette with **Ctrl+K**, **⌘K**, **?** or the search button in the header.
Search for a page, title, issue number or pull request number. Use the arrow keys
to choose a result, Enter to open it and Escape to dismiss the palette.

- Press **g** then **w**, **m**, **i**, **q**, **h** or **a** to jump to Work, Merge, Inbox, Queue, Health or Account.
- Press **j** or **k** to focus the next or previous visible row. In the side-by-side layouts for Work, Merge and Inbox, the detail pane follows keyboard navigation. Queue and Account move focus only. On narrow screens the list stays open until you press Enter to follow a link.
- Press **/** to search the current list or open the palette where there is no search field.
- Press **Escape** to leave search or a detail view. Letter shortcuts pause while typing and can be turned off in the palette.

## Walk through the decisions

- **Work** opens with one priority queue across [dispatchers](../../../GLOSSARY.md). Filter by host when a machine needs attention. Open **PR #184** and inspect rounds 18 and 20. The columns count new comments. The line shows unresolved threads where sampled. Missing evidence leaves a gap. A build failure and a conflict can overlap. Expand the change areas to see work that spans several parts of a repository.
- **Merge** makes ready work easy to act on. Open `index.html?theme=dark#merge/83`, then `index.html?theme=light#merge/88`. Compare what each pick would release. **Move first** changes the local order, **Preview first** shows a hypothetical outcome and **Reset** restores the suggestion. The preview lasts within Merge. The order also appears on Work details until reload.
- **Inbox** keeps requests for a human decision visible independently of the queue. Open `#inbox/46`, follow the linked work, preview a reply and simulate the station's receipt. Sending a choice and seeing it acted on are separate events.
- **Queue** shows issues marked queued. Filter by repository, claim or dependency and sort by priority or update time. Choose **Preview order** and drag the handles or use the move buttons. Exit to discard the preview. It never sets pickup order.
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
- **Personal accounts** simulates adding an account and checking its availability. No provider receives a request.
- **Repositories** lets you search by owner and name. Open a repository to preview pausing new pickups for yourself. Existing work continues. Removing a repository from your list preserves its pickup setting and access. Use **Undo** or restore it from **Removed**. Sign-out or reload resets these changes.

On Work, filter by **studio** to see a repository without priorities or change
areas. Compare it with the mixed list. Missing line counts stay blank and
reported zeroes remain visible. Repository icons are local examples.
Use a browser with HTML popover support for the pickers.

## Implementation handoff

The ranking suggests merging heavier work first so smaller changes can absorb any resulting conflicts. It compares issue priority, the number of pickups waiting for that merge, lines touching high-risk areas, total changed lines, then time ready. Each file counts once even when several sensitive areas cover it. Repository and issue settle ties. The [tests](src/mergeData.test.ts) capture the proposal. Shared files suggest where to recheck. Only fresh evidence can establish a conflict.

| Prototype | Current integration points | What implementation needs |
|---|---|---|
| [Shell](src/main.tsx) and [theme](src/theme.tsx) | [Dashboard app](../../../dashboard/src/app.tsx), [local view](../../../dashboard/src/local-view.ts) | Preserve standalone operation, routing, refresh and administrative views. Treat the host selector as a display filter. |
| [Work model](src/model.ts) and [links](src/shared.tsx) | [Snapshot contract](../../../plugin/dispatch/lib/dashboard-contract.ts), [link resolvers](../../../dashboard/src/links.ts) | Use scoped snapshots and real forge and tracker links. Render plain identifiers where links are unavailable. |
| [Work](src/Work.tsx) | [Work](../../../dashboard/src/work.tsx), [runs](../../../dashboard/src/work-runs.tsx), [PR details](../../../dashboard/src/pr.tsx) | Record comments and the first observed unresolved count per round, revision, freshness, gaps, change areas and activity intervals. Silence cannot establish zero comments or a stall. |
| [Merge](src/Merge.tsx) and [ranking](src/mergeData.ts) | [Merge](../../../dashboard/src/merge.tsx), [ready records](../../../dashboard/src/merge-view.ts) | Recheck the exact head, base and evidence after updates. Other PRs targeting the same repository and base need fresh checks after a merge. Count a pickup only when explicit evidence ties its wait to this merge. `LineReady.unblocks` concerns serialized PRs. |
| [Inbox](src/Inbox.tsx) | [Questions](../../../dashboard/src/question-group-card.tsx), [confirmation](../../../dashboard/src/confirmation.ts), [send status](../../../dashboard/src/send-watch.ts) | Use durable question identifiers, option versions, receiver, authenticated actor, evidence and outcomes. Preserve permissions and confirmation requirements. |
| [Health](src/Health.tsx) and [history](src/healthData.ts) | [Capacity](../../../dashboard/src/capacity.tsx), [Hub health](../../../dashboard/src/hub-health.tsx) | Exclude stale capacity, deduplicate merges by repository and PR, and pool cycle-time samples before taking a median. Respect owner visibility for machine and fleet resources. |

Sample numbers are unique for navigation. Live data needs viewer scope, repository, work identity and exact head. Apply grants before sending records or aggregate counts. Use existing governed data sources and avoid a live request per row. A merge ends a dependency wait. Other eligibility checks still apply. A person's unconditional pickup hold stays until explicitly released. A person-chosen wait on a merge ends when the dispatcher observes that merge. Ranking grants no authority to merge. A future GitHub App approval flow would need separate authorization, revision binding, refresh, confirmation and auditing.

## Design review and assets

The [scorecard](../relay-dashboard.scorecard.md) records the review scope. Real-device usability, keyboard and contrast coverage, viewer permissions and deployment still need separate acceptance.

The Jig symbol and wordmark retain the [existing vector paths](../../../website/src/components/Logo.astro) with theme-specific ink and accent. The build uses the [site favicon](../../../website/public/favicon.svg). Jig's trademark policy applies. [Manrope](assets/font-LICENSE.txt) is included under the Open Font License. Notices for the bundled React packages, Scheduler and Lucide are in [assets](assets/) and embedded in the demo.
