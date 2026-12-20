/** A person's request for another acceptance pass on an epic's current scope. */
import type { AskContext } from "../../ask/lib/station.ts";
import { failureText } from "../../dispatch/lib/text.ts";
import { formatAddress } from "../../shared/address.ts";
import {
  type EpicAcceptRequestPayload,
  encodeEpicAcceptRequest,
  isVerifiedEpicWriter,
  readEpicAcceptRequest,
} from "../../shared/epic-closure.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { currentIso } from "../../shared/time.ts";
import { readEpicWatermark } from "../../skills/do-item/scripts/lib/epic-acceptance.ts";
import {
  CLOSED_STATE_TYPES,
  type Issue,
  type Tracker,
  type TrackerUser,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { openTrackerHere, readHere } from "./answer-tracker.ts";
import {
  NEXT_TICK,
  type PartSent,
  type Planned,
  refused,
  type TickReader,
  trackerWriter,
} from "./plan.ts";

const TICK: TickReader = {
  stage: "epic-accept",
  reader: (tick) =>
    `${tick} on the repository's owner host with epic-accept enabled, once it verifies the request and the epic is ready. It sees only epics assigned to the factory identity or a person it serves`,
};

async function postRequest(
  ctx: AskContext,
  tracker: Tracker,
  epic: Pick<Issue, "identifier" | "id" | "url">,
  payload: EpicAcceptRequestPayload,
  viewer: TrackerUser,
): Promise<Outcome<string | PartSent, "refused">> {
  const key = epic.identifier;
  // Sending again would post a second request, so what was written is said first.
  const posted = (reason: string) =>
    ok({
      sent: epic.url ?? key,
      unsent: `the request is on ${key}, but ${reason}`,
      next: `read the comments on ${key} before sending another request`,
    });
  const at = currentIso();
  const writer = localWriter("tracker", viewer.name);
  const record = encodeEpicAcceptRequest({ key, writer, at }, payload);
  try {
    await tracker.postComment(
      epic.id,
      `Requested a fresh epic acceptance review.\n\n${record}`,
      AbortSignal.timeout(15_000),
    );
  } catch (error) {
    return refused(
      `the write of the request on ${key} did not complete: ${failureText(error)}`,
    );
  }
  const read = await readHere(ctx, `${key}'s comments`, (signal) =>
    tracker.issueComments(key, signal),
  );
  if (!read.ok)
    return posted(`it could not be verified: ${read.failure.reason}`);
  for (const comment of read.value.comments) {
    if (
      comment.author?.id !== viewer.id ||
      comment.editedAt != null ||
      comment.url === undefined ||
      !isVerifiedEpicWriter(comment)
    )
      continue;
    const request = readEpicAcceptRequest(comment.body, key);
    if (!request.ok) continue;
    const { envelope, payload: written } = request.value;
    if (
      envelope.at === at &&
      envelope.writer.host === writer.host &&
      envelope.writer.pid === writer.pid &&
      written.childWatermark === payload.childWatermark &&
      written.epicDescHash === payload.epicDescHash
    )
      return ok(comment.url);
  }
  return posted(
    "it did not read back as a verified write, so no pass will answer it until this credential has write permission",
  );
}

export async function planEpicAccept(
  ctx: AskContext,
  as: string | undefined,
): Promise<Planned> {
  const opened = await openTrackerHere(ctx, ctx.checkout);
  if (!opened.ok) return opened;
  const { config, keys, tracker } = opened.value;
  const key = keys(ctx.address.key);
  if (key === null)
    return refused(`${ctx.address.key} is not an issue key of this tracker`);
  const read = await readHere(ctx, key, (signal) =>
    readEpicWatermark(
      tracker,
      key,
      {
        labels: config.labels,
        states: config.states,
        statesByType: config.adapter === "jira" ? config.jira.statesByType : {},
      },
      signal,
    ),
  );
  if (!read.ok) return read;
  const { epic, childWatermark, epicDescHash } = read.value;
  if (CLOSED_STATE_TYPES.some((state) => state === epic.state.type))
    return refused(`${key} is already closed`);
  const sender = await trackerWriter(tracker, ctx.reading.sourceSec(), as);
  if (!sender.ok) return sender;
  const { repo } = ctx.address;
  return ok({
    address: formatAddress({ ...ctx.address, key }),
    repo,
    verb: "accept",
    writesAs: `${sender.value.login}, the user the tracker's credential acts as here`,
    record: "epic-accept-request for one fresh acceptance review",
    where: epic.url ?? `${repo} ${key}`,
    reader: TICK.reader(NEXT_TICK),
    tick: TICK,
    undo: "delete the request comment before the owner host starts the pass",
    notice: null,
    detail: [
      ["children", childWatermark],
      ["description", epicDescHash],
    ],
    write: () =>
      postRequest(
        ctx,
        tracker,
        epic,
        { childWatermark, epicDescHash },
        sender.value.viewer,
      ),
  });
}
