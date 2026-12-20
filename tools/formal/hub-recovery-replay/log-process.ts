// The recovery log in a process of its own. The process alone opens the log's
// file. It reads one request a line from its standard input and answers each on
// its standard output. Reading is synchronous, so while it answers
// `withCurrentFence` it holds the log's write lock until the Hub's process says
// that it is done, as the log must prevent a fence advance meanwhile.
//
// A test can ask it to withhold obligations from a tail, to leave an entry out
// of one, to accept the append of a fenced coordinator, or to kill itself
// before or after the next append commits.

import { Database } from "bun:sqlite";
import { readSync, writeSync } from "node:fs";
import type {
  AppendRecoveryEntry,
  ReadRecoveryTail,
  RecoveryFence,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { openLocalRecoveryAnchor } from "../../packages/recovery-log/local-anchor.ts";
import { decode, encode } from "./wire.ts";

/** Names an obligation in the rows an entry carries. */
export const OBLIGATION = "obligation-";

type Anchor = ReturnType<typeof openLocalRecoveryAnchor>;

interface LogState {
  anchor: Anchor;
  /** A second connection, for what the log's own port cannot show. */
  raw: Database;
  /** Obligations a tail may hand out; every one unless a test limits them. */
  served: number;
  killAt?: "before" | "after";
  acceptsStale: boolean;
  /** The sequence of a work entry that every tail leaves out. */
  lost?: number;
}

type Handler = (state: LogState, args: never[]) => unknown;

const holdsObligation = (payload: Uint8Array) =>
  new TextDecoder().decode(payload).includes(OBLIGATION);

async function append(state: LogState, request: AppendRecoveryEntry) {
  if (state.killAt === "before") process.kill(process.pid, "SIGKILL");
  const current = await state.anchor.readCoordinator(request.instanceId);
  const sent =
    state.acceptsStale && current.ok
      ? { ...request, ...current.value }
      : request;
  const answer = await state.anchor.append(sent);
  if (state.killAt === "after") process.kill(process.pid, "SIGKILL");
  return answer;
}

/** The tail up to the last obligation the test lets through, without the entry
    the test lost. The head still names the newest entry and nothing is refused
    here, so that only the reader can notice what is missing. */
async function readTail(state: LogState, request: ReadRecoveryTail) {
  const tail = await state.anchor.readTail(request);
  if (!tail.ok) return tail;
  const held = tail.value.entries.filter(
    ({ partition, seq }) => partition !== "work" || seq !== state.lost,
  );
  let obligations = 0;
  const cut = held.findIndex((entry) => {
    obligations += Number(holdsObligation(entry.payload));
    return obligations > state.served;
  });
  const entries = cut === -1 ? held : held.slice(0, cut);
  return { ...tail, value: { ...tail.value, entries } };
}

const HANDLERS: Record<string, Handler> = {
  append: (state, [request]) => append(state, request as never),
  readTail: (state, [request]) => readTail(state, request as never),
  serve(state, [count]) {
    state.served = count as never;
  },
  killAtNextAppend(state, [when]) {
    state.killAt = when as never;
  },
  acceptStale(state) {
    state.acceptsStale = true;
  },
  /** Every obligation the log holds, in order. */
  obligations: ({ raw }) =>
    raw
      .query<{ seq: number; bytes: Uint8Array }, []>(
        `SELECT e.seq,p.bytes FROM recovery_entry e JOIN recovery_payload p
         ON p.instance_id=e.instance_id AND p.digest=e.payload_digest
         WHERE e.p='work' ORDER BY e.seq`,
      )
      .all()
      .filter(({ bytes }) => holdsObligation(bytes))
      .map(({ seq }) => seq),
  lose(state, [seq]) {
    state.lost = seq as never;
  },
};

const pending: string[] = [];
let rest = "";
const bytes = Buffer.alloc(65_536);
const decoder = new TextDecoder();

/** The next request, or nothing once the Hub's process is gone. */
function nextLine(): string | undefined {
  while (pending.length === 0) {
    const count = readSync(0, bytes);
    if (count === 0) return undefined;
    rest += decoder.decode(bytes.subarray(0, count), { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    pending.push(...lines);
  }
  return pending.shift();
}

function reply(value: unknown) {
  const text = Buffer.from(`${encode(value)}\n`);
  for (let sent = 0; sent < text.length; )
    sent += writeSync(1, text, sent, text.length - sent);
}

async function answer(state: LogState, line: string) {
  const { call, args } = decode(line) as { call: string; args: never[] };
  if (call === "withCurrentFence") {
    const [fence] = args as RecoveryFence[];
    return state.anchor.withCurrentFence(fence as RecoveryFence, () => {
      reply("held");
      nextLine();
    });
  }
  const handler = HANDLERS[call];
  if (handler) return await handler(state, args);
  const port = state.anchor as unknown as Record<
    string,
    (...input: never[]) => unknown
  >;
  return await port[call]?.(...args);
}

async function main(path: string, partitions: string) {
  using anchor = openLocalRecoveryAnchor(path, {
    instanceId: "sample",
    partitions: JSON.parse(partitions),
  });
  using raw = new Database(path);
  const state: LogState = {
    anchor,
    raw,
    served: Number.MAX_SAFE_INTEGER,
    acceptsStale: false,
  };
  reply("ready");
  for (let line = nextLine(); line !== undefined; line = nextLine())
    reply(await answer(state, line));
}

if (import.meta.main) {
  const [path = "", partitions = ""] = process.argv.slice(2);
  await main(path, partitions);
}
