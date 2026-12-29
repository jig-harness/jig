// Scope: `jig hub export`: a header, one row a line, and a closing line. Any
// failure ends it without the closing line, so an incomplete copy shows.
import { setTimeout as sleep } from "node:timers/promises";
import { viewerError } from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import type { ExportCollection } from "@jig/protocol/hub-export";
import { cliRequest, type Route } from "./arguments.ts";
import type { HubCall, HubClient } from "./client.ts";

/** How long one page may be refused as busy before the export gives up. */
const PATIENCE_MS = 10 * 60_000;
const MIN_WAIT_MS = 100;
const MAX_WAIT_MS = 60_000;
/** An answer that the same request may get a better one than. */
const PASSING: ReadonlySet<string> = new Set([
  "hub-busy",
  "rate-limited",
  "deadline-passed",
  "dependency-unavailable",
]);

/** A page is only read, so it can be asked for again until it is given. */
async function patiently<R extends Route>(
  ask: () => Promise<HubCall<R>>,
  signal: AbortSignal,
): Promise<HubCall<R>> {
  const untilMs = performance.now() + PATIENCE_MS;
  for (let tries = 0; ; tries++) {
    const result = await ask();
    if (result.ok) return result;
    const { payload, meta } = result.error;
    const { code } = payload;
    // The Hub says it beside the refusal. The contract also allows it inside.
    const retryMs = meta?.retryMs ?? payload.retryMs ?? 0;
    // The waits grow, and differ between callers who were refused together.
    const backoff = MIN_WAIT_MS * 2 ** Math.min(tries, 6) * Math.random();
    const waitMs = Math.max(MIN_WAIT_MS, retryMs) + backoff;
    if (
      !PASSING.has(code) ||
      waitMs > MAX_WAIT_MS ||
      performance.now() + waitMs > untilMs
    )
      return result;
    await sleep(waitMs, undefined, { signal });
  }
}

/** Write the whole export. Returns why it ended early, or that the Hub could not
 * read something, which the copy names. */
export async function runExport(
  client: HubClient,
  collections: readonly ExportCollection[] | undefined,
  signal: AbortSignal,
  output: (text: string) => Promise<void>,
): Promise<ErrorEnvelope | undefined> {
  const line = (record: object) => output(`${JSON.stringify(record)}\n`);
  const hello = await client.hello();
  if (!hello.ok) return hello.error;
  // A start is not repeated: each one stays in the Hub's history.
  const begun = await client.call(
    "export.start",
    cliRequest("export.start", collections ? { collections } : {}),
  );
  if (!begun.ok) return begun.error;
  const { nextCursor, ...header } = begun.reply.payload;
  await line({ kind: "export", v: 1, ...header });
  let rows = 0;
  let leftOut = 0;
  let cursor: string | null = nextCursor;
  while (cursor !== null) {
    const request = cliRequest("export.page", { cursor });
    const page = await patiently(
      () => client.call("export.page", request),
      signal,
    );
    if (!page.ok) return page.error;
    const { payload } = page.reply;
    for (const row of payload.rows) await line({ kind: "row", ...row });
    for (const one of payload.leftOut) await line({ kind: "left-out", ...one });
    rows += payload.rows.length;
    leftOut += payload.leftOut.length;
    cursor = payload.nextCursor;
  }
  await line({
    kind: "end",
    v: 1,
    exportId: header.exportId,
    rows,
    leftOut,
    ...(header.withheld ? { withheld: header.withheld } : {}),
    complete: leftOut === 0,
  });
  return leftOut === 0
    ? undefined
    : viewerError(
        "internal-defect",
        `The copy has everything but ${leftOut} damaged ${leftOut === 1 ? "record" : "records"}. Each has a line with "kind":"left-out", and the Hub's log names it.`,
      );
}
