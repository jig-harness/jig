# Private integration runtime

A private Hub can learn about work by running a poller where the sources
are reachable. The poller reads one tracker namespace or repository at a
time and reports tracker, forge, continuous integration, or inventory pages through the
[generated integration binding](../README.md#audience-bindings).

## Run a poll

Import `poll` from `@jig/integration` in the workspace or from `main.js`
in the built artifact. Call it for each assigned scope on the installation's
polling schedule. Supply these options for each call.

- `target` with the Hub instance, integration credential ID, source instance,
  canonical scope and fact family that own the checkpoint. Use the host ID that
  joining printed as the credential ID: it stays the same when the key is
  replaced, and a checkpoint of another ID is refused.
- `checkpointPath` in a private directory on the reader's machine. Give each
  target and source mode its own checkpoint and schedule one poll at a time
  per checkpoint. Keep the file across process restarts.
- `source` with a read-only page reader and the maximum cost of one attempted
  read in the source's cost unit. The reader uses the source's governed
  transport and honors the supplied item limit and cancellation signal.
- `send` with the transport that `createHubTransport({ enrollmentFile, target })`
  returns. Pass the same `target`: the transport sends nothing when the file
  belongs to another Hub or host. `enrollmentFile` is the private file that
  [joining the Hub](../hub/README.md#private-connectors) with
  `--role integration` left on this machine:
  `~/.jig/dispatcher/<instance>.json`. Every request is signed anew with the
  key in it, also when the poller resends a saved batch, and no reply counts
  unless the Hub's pinned key signed it. The file is read for each request, so
  a replaced key or a restarted host needs no restart of the poller.
- `limits` with the page count, items per page, minimum interval between source
  reads, elapsed time and source spend allowed in one call. The poller
  charges the declared read ceiling for every attempted read. The checkpoint
  retains the last read admission time across calls and restarts.
- Optional `onDiagnostic` with a synchronous callback for local troubleshooting.
  The callback receives the original exception or validation detail, which
  can contain private paths or source data. The poll result carries status
  and progress.

An observation reader returns one typed batch and a durable next cursor.
A terminal page can be empty, in which case the poller keeps its acknowledged
cursor. Report a known gap on the affected page. An inventory reader receives
a Hub-issued boundary and the next page number. It keeps its snapshot token
and consistency mode through the scan. A complete consistent snapshot needs
the provider attestation for that boundary.

The checkpoint contains the pending request before it is sent. A validated
acknowledgement advances the cursor. An interrupted send resumes with the same
message ID, idempotency key and payload before the poller reads another page.
An expired inventory boundary ends the scan and the next poll can obtain
a fresh boundary. The result reports the last acknowledgement, completed
sync and known gap times, the number of open gaps, the latest repair and
whether the current sync is incomplete.

## Repair a gap

The checkpoint records each gap as the range the source or the Hub could not
take: from the cursor of the first missing page to the cursor after the last
one, or an inventory scan that did not finish. Later pages of an observation
reader are read from its own cursor and never clear a gap, and neither does
sending an earlier page again. Copying the checkpoint back from a backup keeps the gaps it held.

Call `poll` with `repair: true` to read only what is missing, then stop.

- An observation reader is asked for each recorded range once. `repair.until`
  in the read context names the cursor to stop at, or null for the end of the
  source. Answer `done` when the range is read through, and report `gap` on a
  page that is still missing. The next repair reads the ranges that were not
  tried yet first.
- An inventory reader scans the whole scope again, because a scan has no pages
  that can be read on their own. Any later complete scan counts as the repair.

A page leaves the gap once the Hub acknowledges it, or when the source says
there is nothing in it. What the repair did not reach, and a page the Hub
refuses again, stay recorded and hold up nothing else. The checkpoint keeps the
newest repairs with their range, time, method and the credential that made
them. The result gives `openGaps` and `lastRepair`, without the cursors.
Reading a range again does not move the time of the last completed sync. An
interrupted repair page is sent again by the next poll of either kind.

When there is no room for more ranges, the poller joins the newest ones, so a
repair may read some pages twice. A gap kept by an earlier version has no
range, and its repair reads from the start of the source.

## Refused batches

When the Hub names a batch in a `stale-revision` or `key-reused` refusal,
the poller reports the refusal to `onDiagnostic`, drops the page, records a gap
and goes on with the next page in the same run. The gap stays until a
[repair](#repair-a-gap) covers it. An inventory scan cannot skip a page, so
those refusals end the scan and the next run starts a new one.

The result gives `refused` (the batches dropped in this run) and `lastRefusal`
with the code and time of the latest one. The checkpoint keeps the cursor for
the latest refusal and the ranges that still need repair. When the run stops
on nothing else, `pollFailureOf` returns the reason.

Other refusals stop the run and keep the request pending. The next run sends
the same request again while any inventory boundary is still valid. This
includes `invalid-request` even when it names the request. The Hub uses that
code for causes such as an incompatible request, a wrong route or an
`observedAtMs` more than 30 seconds ahead of its clock. A page that fails
validation before it is sent also stops the run.

After `invalid-request`, the poller paces retries using `minReadIntervalMs`.
If the run's deadline cannot fit the wait, it
returns `rate-limited` and keeps the request. After correcting an invalid
observation at its source, run with `repair: true` to read the refused range
again. The poller saves the range as a gap before replacing the pending
request. A failed repair already has a recorded gap, so an ordinary poll can
resume from its own cursor. When a pending inventory scan expires, a fresh
scan can read the corrected inventory.
