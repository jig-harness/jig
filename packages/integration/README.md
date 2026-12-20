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
  canonical scope and fact family that own the checkpoint.
- `checkpointPath` in a private directory on the reader's machine. Give each
  target and source mode its own checkpoint and schedule one poll at a time
  per checkpoint. Keep the file across process restarts.
- `source` with a read-only page reader and the maximum cost of one attempted
  read in the source's cost unit. The reader uses the source's governed
  transport and honors the supplied item limit and cancellation signal.
- `send` with the governed Hub transport. It takes the generated method,
  path and body and an abort signal. It authenticates replies before
  returning their envelope body. The send adapter supplies fresh request
  authentication when the poller resends a saved batch.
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
