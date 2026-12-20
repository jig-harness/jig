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
sync and known gap times and whether the current sync is incomplete.

## Refused batches

Resending a batch cannot help once the Hub has read it and answered
`invalid-request`, `stale-revision` or `key-reused` for that request. The
poller reports the refusal to `onDiagnostic`, drops the page, records a gap and
goes on with the next page in the same run. The gap stays until a repair or
full rescan.

The Hub also answers `invalid-request` when the cause is not the page itself: a
clock ahead of the Hub's, a newer poller than the Hub, or a wrong route. So
after dropping a page for `invalid-request`, the poller keeps the next one so
refused pending until the Hub has accepted a batch. Such a cause then costs one
page, not the whole source. Two invalid pages in a row also wait there.

The result gives `refused` (the batches dropped in this run) and
`lastRefusal` with the code and time of the latest one. The checkpoint also
keeps the cursor that page was read from, for the latest refusal only. When the
run stops on nothing else, `pollFailureOf` returns the reason.

The Hub refuses an `observedAtMs` more than 30 seconds ahead of its clock with
`invalid-request`, so stamp observations from a synchronized clock.

Every other refusal, such as `outside-scope`, `grant-stale` or
`recovery-paused`, concerns the transport, the credential, the grant or the
Hub. So does a refusal that does not name the request, such as one for a
malformed header. The run stops, and the next one sends the same request again.
A page that fails validation before it is sent also stops the run.

An inventory scan cannot skip a page. When the Hub refuses one of its requests
with a code from the first list, the run ends with that code and the next run
starts a new scan.
