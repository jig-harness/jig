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

/**
 * What discovery saw: the holder evidence and the reader's session id as it
 * answered. The holder narrows the id to its grammar; the claim marker's
 * `session` and a footprint's `pickup` keep the id as the reader gave it.
 */
export interface PickupObservation {
  holder: PickupHolder;
  session: string | null;
}

/** Workspace paths stay on the host. The tracker carries a digest of the root. */
export async function pickupObservation(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<PickupObservation> {
  const observed = await runningSession(env);
  const session = observed?.session ?? null;
  return {
    holder: {
      harness: observed?.harness ?? null,
      session: matches(PICKUP_SESSION_SHAPE, session) ? session : null,
      workspace: digest(root),
    },
    session,
  };
}

export async function pickupHolder(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<PickupHolder> {
  return (await pickupObservation(root, env)).holder;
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
  // The claim has already landed: encoding (which refuses a key outside the
  // envelope's pattern) and posting are both contained so its result stands.
  try {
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
    await tracker.postComment(key, `${data}\nInteractive pickup recorded.\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `could not confirm the pickup holder comment on ${key}: ${detail}`,
    );
  }
}
