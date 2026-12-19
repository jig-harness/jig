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

## Walk through the decisions

- **Work** opens with one priority queue across [dispatchers](../../../GLOSSARY.md). Filter by host when a machine needs attention. Open **Account schema** and inspect rounds 18 and 20. The columns count new comments. The line shows unresolved threads where sampled. Missing evidence leaves a gap. A build failure and a conflict can overlap. Expand the change areas to see work that spans several parts of a repository.
- **Merge** makes ready work easy to act on. Open `index.html?theme=dark#merge/83`, then `index.html?theme=light#merge/88`. Compare what each pick would release. **Move first** changes the local order, **Preview first** shows a hypothetical outcome and **Reset** restores the suggestion. The preview lasts within Merge. The order also appears on Work details until reload.
- **Inbox** keeps requests for a human decision visible independently of the queue. Open `#inbox/46`, follow the linked work, preview a reply and simulate the station's receipt. Sending a choice and seeing it acted on are separate events.
- **Health** shows outcomes and resource use. Change the range and the host filter. Pine has a stale report, so the combined view flags partial coverage. Occupancy measures time using agent slots.

Try desktop and phone widths, including 390 and 320 pixels. The phone moves navigation to the bottom. The upper-right theme control offers System, Light and Dark. System follows device changes. Browser storage retains a preference where supported. The optional theme query overrides it for that visit.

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
