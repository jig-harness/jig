# Connecting Relay to a running dashboard

A person moving from Work to Merge should see the same change, the same
revision and the same permission to act. Build that shared read path first.
The [kit](README.md) defines the interactions. The
[Stage 3 review](stage-3-review.md) records earlier hosted acceptance cases. The merge request flow below supersedes its desktop-only interaction.
For fields and allowed operations use the
[viewer schema](https://github.com/jig-harness/jig/blob/main/design/hub-protocol/schemas/viewer.schema.json)
and [operation catalog](https://github.com/jig-harness/jig/blob/main/design/hub-protocol/catalog-identity-and-sources.md).
These describe a contract. Verify support in the deployment before enabling
a feature. Keep the [demo clock](src/Demo.tsx), fixtures and sample
credentials out of the running dashboard.

## 1. Keep the data sources separate

Preserve standalone operation. Adapt the existing
[dashboard reads](https://github.com/jig-harness/jig/blob/main/dashboard/src/api.ts)
and [Dispatch types](https://github.com/jig-harness/jig/blob/main/plugin/dispatch/lib/dashboard-contract.ts)
such as `LineSnapshot` and `LineReady` to the views. Keep the age of the
dispatcher report separate from the age of the local host observation.
The hosted adapter consumes the [viewer feed](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#viewer-feed).
Both adapters should supply the source of each fact, its observation time
when available, its scope and whether coverage is complete.

1. Establish identity with `viewer.hello`. Use `instanceId`, `principalId`,
   `principalKind`, `scopeDigest` and `grantRevision` to isolate state.
   Use capabilities and `fleetScope` to decide what to request. Apply grants
   before matching, counting or offering commands.
2. Stage all pages of one `viewer.snapshot` under that scope. Publish them
   together. Start `viewer.changes` with the first page’s feed cursor.
   If a change arrives in parts, request each next `partIndex` with the last
   committed cursor and the same `batchId`, verify `batchTotal` and contiguous
   `batchPart` values, suspend commands and publish only the complete revision
   with its final non-null cursor. Discard mismatched parts and resume from the
   last committed cursor; reload when the batch is incomplete, inconsistent,
   reset or expired.
3. On sign-out, account change, narrower grants or expiry, clear the screen,
   pending confirmations, search results, local secrets and cached rows.
   Cancel requests and discard late replies from the previous scope.
   Never restore a cursor without its corresponding data. On reconnect
   obtain current authority and evidence before restoring actions.

## 2. Resolve a route once for every view

[Shell](src/main.tsx) composes the signed-in pages. [Routing](src/model.ts)
parses sample addresses such as `#merge/83?state=checking`. Here 83 is an
issue number. The corresponding pull request (PR) is 201. In production
resolve the instance, repository and `workId` before selecting a row.
Use `inboxId` for questions and keep the forge and tracker references
distinct. Ignore demo parameters in production. A direct link must pass
the same access checks as a list selection. Give missing and inaccessible
records the same unavailable state.

Use [WorkItem and PageProps](src/shared.tsx) to locate presentation
assumptions. Replace the fixture joins with these reads.

| Surface | Authoritative input | What to keep distinct |
| --- | --- | --- |
| [Work](src/Work.tsx) and [palette](src/Commands.tsx) | `work.list`, `viewerRowUpdate`, then `work.show` on selection | Show tracker state, dispatch state and merge readiness independently. Preserve multiple linked records and their `linkSource`. Ask the person to choose among visible matches for an ambiguous number. |
| [Queue](src/Queue.tsx) | `work.list` with `workflowStates: ["queued"]` | `unclaimedOnly` is a separate filter. Omitted host and blocker fields give no evidence of eligibility. `updatedAtMs` measures last update. A local reorder never sets pickup order. |
| [Activity and epic progress](src/Activity.tsx) | `host.capacity` and `work.list` with `epicIds` and `includeRecentlyDone` | Use `hostMetrics24h` for attempts and utilization. Count distinct visible children by workflow state, label the closure window and mark partial results. Keep cancellations separate. Link dependencies only between visible endpoints. |
| [Health](src/Health.tsx) | `viewerHealthSummary` and paged `host.capacity` | Hide the host picker for fleet scope `none`. Only `all` supports fleet totals. Exclude offline capacity. Missing metrics stay unavailable. Never average host medians. Longer histories and model costs are examples. |

Use the same query for displayed rows, counts and keyboard targets. Clear
pagination when filters or sort change. Follow the list’s opaque cursor,
leave a missing total unknown and refresh affected pages after feed changes.
Keep list cursors separate from feed cursors. Use the existing governed
transport and fetch expanded evidence on demand. Avoid per-row forge calls.

Keep measured zero additions and deletions. Missing priority and area
classifications can be omitted without hiding a known diff. A total comment
count cannot reconstruct rounds. Per-item model, agent account, active
intervals and last contact need authorized item reports. A host heartbeat
cannot establish contact with the agent on one PR.

## 3. Separate identity, preferences and authority

| Demo | Production boundary |
| --- | --- |
| [Profile](src/Profile.tsx) and [Account](src/Account.tsx) | Use the deployment’s sign-in and sign-out owner. A managed gateway owns its session. Derive a fallback avatar locally from an approved display label. The demo’s name, providers, permissions and expiry are fictional. Grant expiry and provider session expiry can differ. |
| [Personal AI accounts](src/PersonalAccounts.tsx) | The viewer, agent account and provider login are separate identities. A provider quota report cannot authorize linking, reconnecting or removing credentials. Leave these simulations out until a connection service supports them. |
| [Repository controls](src/RepoControls.tsx) | Visible work gives a partial repository list. Use only authorized names and validated [icons](src/RepoIcon.tsx). Removing a personal list entry preserves access, ongoing work and pickup settings. The personal pickup pause is a proposal. A single work hold or an administrative stop cannot implement it. |

## 4. Enable one action at a time

Recheck permission, target and evidence on submission. Disable writes on
disconnect. Measure expiry from server time and elapsed monotonic time,
allowing for transit delay. After sleep or uncertain timing, refresh before
showing an enabled command. Keep credentials and proofs out of diagnostics.

- **Inbox.** Bind the [choice](src/Inbox.tsx) to `viewerDecision`, including
  occurrence, question digest, receiver, destination and selected answer.
  An updated question cancels confirmation. Reuse the dashboard’s
  [confirmation bindings](https://github.com/jig-harness/jig/blob/main/dashboard/src/confirmation.ts)
  and [answer tracking](https://github.com/jig-harness/jig/blob/main/dashboard/src/send-watch.ts).
  A provider accepting the comment and a station acting on it are separate
  observations. After an uncertain response, read back before retrying.
- **Personal writes.** Follow `OP-VIEW-14` and the
  [browser action decision](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md).
  Confirm actor, target and exact write. Send through the approved provider
  module directly to its secure origin. Reject redirects. Never send the
  person’s forge or tracker token through the Hub.
- **Hub requests.** Retry, hold, release and stop require `work.read`, `work.operate`,
  the exact origin, the session’s cross-site request forgery protection
  token and a stable `idempotencyKey` for each intent. Bind the required
  evidence revision or stop scope. Follow `request.recorded` with
  `request.show`. Only a human can lift a human stop.
### Request a merge from a phone or desktop

[MergeControl](src/MergeControl.tsx) demonstrates the same proposed request
on both devices. The current viewer contract provides no operation for
submitting this merge request. Keep live submission unavailable until
the deployment supports an authorized operation. Never use a generic
request or the trusted publisher’s delegated merge as a substitute.

1. Show the requester the repository, pull request, source commit, target
   branch, protected files and check results. Bind confirmation to that
   evidence revision. A changed target or expired evidence invalidates
   confirmation, [ranking](src/mergeData.ts) and preview together.
2. The Hub would authenticate the viewer, check the grant for this exact
   action and target, and route the request to the responsible dispatcher.
   Record who asked and a stable request identity to prevent duplicates.
   The viewer needs no direct forge merge credential.
3. The dispatcher agent would recheck authority, head, base, dependencies,
   holds and required checks immediately before merging. Refuse a stale
   or unauthorized request. Only the dispatcher uses its existing merge
   authority, and only after the checks pass.
4. Track the result separately from the Hub receipt. After an uncertain
   send, reconcile with the forge before offering any retry. Show **Merged**
   only on verified evidence for this pull request and revision. A missing
   row cannot establish success. The [demo transitions](src/flow.ts) use
   fictional replies. Automatic merging and branch ordering also require
   explicit support.

## 5. Verify the boundaries

Run the [kit checks](README.md#open-the-demo) after each change. Exercise
the following in a browser and against controlled integration fixtures before
enabling live commands.

| Exercise | Expected result |
| --- | --- |
| Use [shortcuts](src/shortcuts.ts) and the [picker](src/Picker.tsx) at 320, 390 and 1440 pixels in each theme. Type into search, open a dialog and dismiss it. | Letter commands stay quiet while typing. Focus returns to the trigger. In split views the detail follows the focused row. A narrow list stays open until activation. Check [row navigation](src/rowNavigation.test.ts) and [key handling](src/shortcuts.test.ts). |
| Load a direct link while another account’s search is pending. Revoke a grant halfway through a batch. | No old row, suggestion, count or confirmation reappears. A restored session starts with fresh authority. Check the [profile cases](src/profile.test.tsx) separately from real session expiry. |
| Filter Work to studio, switch dispatch scope and refresh Queue during a preview. Disconnect before a capacity update. | Known diffs survive missing metadata. Preview order stays local. Stale reports show their age. Check [view tests](src/views.test.tsx) and [history calculations](src/healthData.test.ts). |
| Change a PR’s head during confirmation, fail a check and lose the reply to a later send. Open the same record on a phone. | Work and Merge agree, the old confirmation is unusable, and uncertainty offers no blind retry. Compare [transition tests](src/flow.test.ts) with the actual forge readback. |

Record the build, role, device, inputs and observed outcome for each case.
A passing offline test establishes presentation behavior only. Verify
authorization, data isolation and real-device input separately.
