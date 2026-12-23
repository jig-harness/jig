/** Evidence of the session doing a pickup, recorded independently of claim ownership. */
import { runningSession } from "../../../../../plugin/shared/agent-harness/index.ts";
import {
  decodeMarker,
  encodeMarker,
} from "../../../../../plugin/shared/records/envelope.ts";
import {
  PICKUP_HOLDER_PAYLOAD_SHAPE,
  PICKUP_SESSION_SHAPE,
  type PickupHolder,
} from "../../../../../plugin/shared/records/pickup-holder-shape.ts";
import {
  digest,
  localWriter,
} from "../../../../../plugin/shared/records/writer.ts";
import { matches } from "../../../../../plugin/shared/shapes.ts";
import { currentIso } from "../../../../../plugin/shared/time.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

/** Workspace paths stay on the host. The tracker carries a digest of the root. */
export async function pickupHolder(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<PickupHolder> {
  const observed = await runningSession(env);
  const session = observed?.session;
  return {
    harness: observed?.harness ?? null,
    session: matches(PICKUP_SESSION_SHAPE, session) ? session : null,
    workspace: digest(root),
  };
}

const MARKER = "jig:pickup-holder";
const KIND = "tracker-pickup-holder";

/** An observation on this item. The caller establishes the comment's trust. */
export function readPickupHolder(body: string, key: string) {
  if (!body.includes(`<!-- ${MARKER}`)) return null;
  const read = decodeMarker(body, MARKER, KIND);
  if (!read.ok || read.value.envelope.key !== key) return null;
  const { envelope, payload } = read.value;
  return matches(PICKUP_HOLDER_PAYLOAD_SHAPE, payload)
    ? { holder: payload.holder, writer: envelope.writer, at: envelope.at }
    : null;
}

/** A successful interactive claim with claim markers disabled records an observation of its holder. */
export async function recordPickupHolder(
  tracker: Pick<Tracker, "postComment">,
  key: string,
  holder: PickupHolder,
): Promise<void> {
  const data = encodeMarker(
    MARKER,
    {
      kind: KIND,
      v: 1,
      key,
      at: currentIso(),
      writer: localWriter("tracker"),
    },
    { holder },
  );
  try {
    await tracker.postComment(key, `${data}\nInteractive pickup recorded.\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `could not confirm the pickup holder comment on ${key}: ${detail}`,
    );
  }
}
