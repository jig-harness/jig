/** The act phase's start inputs under its lock: host inputs first, then any credential check it settles. */
import type { TickReceipt } from "../receipts.ts";
import { credentialCheckReport } from "./credential-recheck.ts";
import {
  deadlineOf,
  readHostInputs,
  type TickContext,
} from "./tick-context.ts";

export async function readActInputs(
  context: TickContext,
  receipt: TickReceipt,
): Promise<void> {
  Object.assign(context, readHostInputs(context.options));
  Object.assign(
    receipt,
    await credentialCheckReport(
      context.options,
      deadlineOf(context.options.machine, context.startedMs),
    ),
  );
}
