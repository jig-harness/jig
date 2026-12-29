// Scope: the live pages of a Team load run. Each belongs to a person of its
// own, holds one poll for changes all the time and reads its first page again
// every few seconds, as people who open and reload it do.
import { isRecord } from "../../../lib/record.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { bearer, frame } from "../hub-viewer-requests.ts";
import type { Program } from "../hub-program-install.ts";
import { administer, ANSWER_WITHIN_MS } from "./fleet.ts";
import { titlesIn } from "./sources.ts";

const HOLD_MS = 25_000;
export const PAGE_ROWS = 50;

export const allow = (
  program: Program,
  viewer: string,
  repositories: readonly string[],
) =>
  administer(program, "allow", {
    viewer,
    days: 30,
    scope: {
      capabilities: ["health.read", "work.read"],
      repositories,
      fleetScope: "none",
    },
  });

export interface Page {
  readonly viewer: string;
  readonly token: string;
}

/** Let one person in, with a token for their page. */
export async function openPage(
  program: Program,
  name: string,
  repositories: readonly string[],
): Promise<Page> {
  const viewer = `front:${name}@example.com`;
  await allow(program, viewer, repositories);
  const { token } = await administer<{ token: string }>(program, "token", {
    viewer,
    tokenClass: "human-cli",
    label: "page",
    hours: 1,
  });
  return { viewer, token };
}

async function read(
  feedUrl: string,
  { token }: Page,
  path: string,
  kind: string,
  payload: object,
  signal?: AbortSignal,
) {
  const response = await fetch(new URL(path, feedUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer(token) },
    body: JSON.stringify(frame(kind, payload)),
    signal: AbortSignal.any([
      AbortSignal.timeout(ANSWER_WITHIN_MS),
      ...(signal ? [signal] : []),
    ]),
  });
  const text = await response.text();
  return { status: response.status, text };
}

function payloadOf(text: string): Record<string, unknown> {
  const reply: unknown = JSON.parse(text);
  if (!isRecord(reply) || !isRecord(reply.payload))
    throw new HubFixtureError(`not a reply of the Hub: ${text.slice(0, 200)}`);
  return reply.payload;
}

const codeOf = (text: string) => payloadOf(text).code;

export async function snapshot(
  feedUrl: string,
  page: Page,
  pageCursor?: string,
  signal?: AbortSignal,
) {
  const query = {
    views: ["work", "merge", "inbox"],
    limit: PAGE_ROWS,
    ...(pageCursor ? { pageCursor } : {}),
  };
  const ask = () =>
    read(feedUrl, page, "/feed/snapshot", "viewer.snapshot", query, signal);
  let reply = await ask();
  // The grant changed while the Hub read for it. A page then asks once more.
  if (reply.status !== 200 && codeOf(reply.text) === "grant-changed")
    reply = await ask();
  if (reply.status !== 200)
    throw new HubFixtureError(`viewer.snapshot: ${reply.text}`);
  const payload = payloadOf(reply.text) as {
    cursor: string;
    page: { nextCursor?: string | null };
    rows: unknown[];
  };
  return { ...reply, payload };
}

/** How many attempts a reply with Health totals counts, over all its days. */
function attemptsIn(totals: Record<string, unknown>): number {
  const days = Array.isArray(totals.series) ? totals.series : [];
  // No attempt of the run has a time of its own, so each is a missing one.
  return days.reduce(
    (sum: number, day) => sum + Number(day?.agentDurationMs?.missing),
    0,
  );
}

/** Everything a person's Work pages and Health totals say, page after page. */
export async function readAll(feedUrl: string, page: Page) {
  const texts: string[] = [];
  let rows = 0;
  let next: string | undefined;
  do {
    const { text, payload } = await snapshot(feedUrl, page, next);
    texts.push(text);
    rows += payload.rows.length;
    next = payload.page.nextCursor ?? undefined;
  } while (next);
  let attempts = 0;
  for (const [path, kind] of [
    ["/feed/health/totals", "health.totals"],
    ["/feed/health/deliveries", "health.deliveries"],
  ] as const) {
    const { status, text } = await read(feedUrl, page, path, kind, { days: 7 });
    if (status !== 200) throw new HubFixtureError(`${kind}: ${text}`);
    texts.push(text);
    if (kind === "health.totals") attempts = attemptsIn(payloadOf(text));
  }
  return { rows, attempts, text: texts.join("\n") };
}

export interface PageLog {
  /** How long each first page took that was asked for during the burst. */
  readonly snapshots: number[];
  /** When this page first showed a title. */
  readonly shownAt: Map<string, number>;
  /** Every reply, with when it was asked for and when it was there. */
  readonly replies: {
    readonly askedAt: number;
    readonly at: number;
    readonly text: string;
  }[];
  /** The code of each held poll that the Hub refused. */
  readonly refusals: string[];
}

/** Keep one page open until `over`. The burst has ended at `calm`. */
export async function watch(
  feedUrl: string,
  page: Page,
  reloadMs: number,
  { calm, over }: { readonly calm: AbortSignal; readonly over: AbortSignal },
): Promise<PageLog> {
  const log: PageLog = {
    snapshots: [],
    shownAt: new Map(),
    replies: [],
    refusals: [],
  };
  const show = (askedAt: number, text: string) => {
    const at = performance.now();
    log.replies.push({ askedAt, at, text });
    for (const title of titlesIn(text))
      if (!log.shownAt.has(title)) log.shownAt.set(title, at);
  };
  async function open() {
    const inBurst = !calm.aborted;
    const askedAt = performance.now();
    const { text, payload } = await snapshot(feedUrl, page, undefined, over);
    if (inBurst) log.snapshots.push(performance.now() - askedAt);
    show(askedAt, text);
    return payload.cursor;
  }
  async function reload() {
    while (!over.aborted) {
      await Bun.sleep(reloadMs);
      if (!over.aborted) await open();
    }
  }
  async function follow(from: string) {
    let cursor = from;
    while (!over.aborted) {
      const askedAt = performance.now();
      const reply = await read(
        feedUrl,
        page,
        "/feed/changes",
        "viewer.changes",
        { cursor, waitMs: HOLD_MS },
        over,
      );
      if (reply.status !== 200) {
        // The page stays open and asks again from where it was.
        log.refusals.push(String(codeOf(reply.text)));
        await Bun.sleep(1_000);
        continue;
      }
      show(askedAt, reply.text);
      const { cursor: next } = payloadOf(reply.text);
      cursor = typeof next === "string" ? next : await open();
    }
  }
  try {
    await Promise.all([follow(await open()), reload()]);
  } catch (error) {
    // The end of the run cuts off what a page still waits for.
    if (!over.aborted) throw error;
  }
  return log;
}
