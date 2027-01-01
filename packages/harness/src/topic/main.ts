// Scope: `jig topic`, `jig decision` and `jig task`, by which an agent's session
// keeps a topic in the Hub, asks its owner and hands them tasks. A lead's key goes from the Hub into its
// file and from there to the Hub, and into nothing that this program prints.
import { closeSync, openSync, readSync } from "node:fs";
import { viewerExit } from "@jig/protocol/bindings/cli";
import {
  MAX_ASK_BYTES,
  PERSON_REQUIRED,
  TOPIC_NOT_HERE,
  type TopicCalls,
  topicPayloadProblem,
} from "@jig/protocol/topic-calls";
import { isoFromMs } from "../../../../plugin/shared/time.ts";
import { cliRequest } from "../hub/arguments.ts";
import { connectHub, type HubClient } from "../hub/client.ts";
import { jigHome } from "../record.ts";
import { errorName } from "../refusal.ts";
import {
  parseTopicArgs,
  type TopicFamily,
  type TopicInvocation,
} from "./arguments.ts";
import {
  type KeptLead,
  keepLead,
  keptLead,
  prepareLeads,
} from "./lead-file.ts";
import {
  backOff,
  type Code,
  endOf,
  type Held,
  knowsNoTasks,
  mayPass,
  type Refusal,
  unreadAnswers,
  WAIT_EXITS,
  waitForAnswers,
  WaitRefused,
} from "./wait.ts";

type Call = Extract<TopicInvocation, { kind: "call" }>;

/** What helps after a refusal of the token itself. The Hub refuses it before it
 * looks at the call, so it can't name what the session needs next. */
const TOKEN_ENDED =
  "Ask your person for a new one: in Jig, under Jig tokens, for An agent I talk to. A topic goes on only if they choose it there. Then set JIG_HUB_TOKEN.";
const hubSaid = (code: Code, reason: string) =>
  code === "token-revoked" ? `${reason}. ${TOKEN_ENDED}` : reason;

const refusalTold = ({ code, reason }: Refusal) =>
  new Told(code, hubSaid(code, reason));

/** Ends the command. The reason never holds a key, a token or a file's words. */
class Told extends Error {
  readonly code: Code;
  constructor(code: Code, reason: string) {
    super(reason);
    this.code = code;
  }
}

/** The whole file, at most as large as the largest request. */
function readInput(path: string): string {
  const bytes = Buffer.alloc(MAX_ASK_BYTES + 1);
  let size = 0;
  try {
    const file = path === "-" ? 0 : openSync(path, "r");
    try {
      for (let read = -1; read !== 0 && size < bytes.length; size += read)
        read = readSync(file, bytes, size, bytes.length - size, null);
    } finally {
      if (file !== 0) closeSync(file);
    }
  } catch (error) {
    throw new Told(
      "invalid-request",
      `Could not read --file: ${errorName(error)}.`,
    );
  }
  if (size > MAX_ASK_BYTES)
    throw new Told(
      "payload-too-large",
      `--file holds more than ${MAX_ASK_BYTES / 1024} KiB.`,
    );
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, size),
    );
  } catch {
    throw new Told("invalid-request", "--file is not UTF-8 text.");
  }
}

function fileValue({ path, field }: NonNullable<Call["file"]>): unknown {
  const text = readInput(path);
  if (field === "text") return text.trimEnd();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Told("invalid-request", "--file is not valid JSON.");
  }
  return field === "task" ? taskIn(value) : value;
}

/** A task as the file has it, all in one, with its words apart from the rest. */
function taskIn(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const { stopped, dueAtMs, device, ...wording } = value as Record<
    string,
    unknown
  >;
  return {
    wording,
    ...Object.fromEntries(
      Object.entries({ stopped, dueAtMs, device }).filter(
        ([, one]) => one !== undefined,
      ),
    ),
  };
}

/** The kept lead, with the key that only the Hub gets. */
function leadNamed(home: string, name: string): KeptLead {
  const kept = keptLead(home, name);
  if (typeof kept === "string") throw new Told("invalid-request", kept);
  return kept;
}

/** The whole payload, with the lead that the file keeps. */
function payloadOf({ route, payload, lead, file }: Call, home: string) {
  const whole = { ...payload };
  if (file) whole[file.field] = fileValue(file);
  let instanceId: string | undefined;
  let held: Held | undefined;
  if (lead !== undefined) {
    const kept = leadNamed(home, lead);
    const { topicId, term, leadKey } = kept;
    // Reading takes no lead. Saying what was read does.
    held = { topicId, term, leadKey };
    Object.assign(whole, route === "topic.read" ? { topicId } : held);
    ({ instanceId } = kept);
  }
  const problem = topicPayloadProblem(route, whole);
  if (problem !== undefined)
    throw new Told(
      "invalid-request",
      `Nothing was sent. The value at ${problem.replace("task.wording", "task")} is missing, too long or not of its kind.`,
    );
  return { whole, instanceId, held };
}

/** Refusals that say the Hub wrote nothing. After any other the outcome is open. */
const DECIDED: ReadonlySet<Code> = new Set<Code>([
  "invalid-request",
  "unauthorized",
  "outside-scope",
  "not-found",
  "stale-revision",
  "key-reused",
  "lease-lost",
  "rate-limited",
  "payload-too-large",
  "instance-mismatch",
  "attempt-closed",
  "effect-forbidden",
  "already-consumed",
  "exclusivity-held",
]);

interface Sent {
  readonly line: string;
  /** What is left to do once the line was printed. */
  readonly printed?: () => Promise<void>;
}

/** Tells the Hub, once the answers were printed, that this session has them.
 * `patient` stands a short outage, for a command that nobody watches. */
const receivedBy =
  (client: HubClient, held: Held, through: number, patient = false) =>
  async (): Promise<void> => {
    const heard = {
      act: "heard",
      ...held,
      through,
      idempotencyKey: crypto.randomUUID(),
    };
    const say = () =>
      client.call("topic.write", cliRequest("topic.write", heard));
    let said = await say();
    for (
      let tries = 0;
      patient && !said.ok && mayPass(said.error.payload.code) && tries < 8;
      tries++
    ) {
      await backOff(tries, said.error.payload, 10_000);
      said = await say();
    }
    if (said.ok) return;
    const { code, reason } = said.error.payload;
    throw new Told(
      code,
      `${reason} The answers are printed above. This command could not confirm their receipt.`,
    );
  };

/** The Hub of this machine, which is the one that gave the lead. */
async function reachedHub(env: NodeJS.ProcessEnv, ownHub: string | undefined) {
  const connection = connectHub(env, new AbortController().signal);
  if ("error" in connection)
    throw new Told(
      connection.error.payload.code,
      connection.error.payload.reason,
    );
  const hello = await connection.client.hello();
  if (!hello.ok) throw refusalTold(hello.error.payload);
  const { instanceId } = hello.reply.payload;
  if (ownHub !== undefined && ownHub !== instanceId)
    throw new Told(
      "instance-mismatch",
      "Another Hub gave this lead. Nothing was sent.",
    );
  return { client: connection.client, instanceId };
}

/** What no session read yet, for the one that just took the lead. */
async function unreadFor(client: HubClient, held: Held, lead: string) {
  const next = `jig topic read answers --lead ${lead}`;
  const read = await unreadAnswers(() => client, held.topicId);
  if (!("entries" in read))
    return {
      shown: {
        say: `The answers could not be read. Read them before you do anything else: ${next}`,
      },
    };
  const { entries, through, more } = read;
  return entries.length && through !== undefined
    ? {
        shown: {
          answers: { entries, through, more },
          ...(more
            ? {
                say: `There are more answers. Read them before you do anything else, until none is left: ${next}`,
              }
            : {}),
        },
        printed: receivedBy(client, held, through),
      }
    : { shown: {} };
}

/** Keeps the key that a write gave, and shows the name of the lead instead. */
async function leadTaken(
  {
    leadKey,
    ...receipt
  }: TopicCalls["topic.write"]["reply"]["payload"] & {
    readonly leadKey: string;
  },
  {
    home,
    client,
    instanceId,
    isNext,
    again,
  }: {
    home: string;
    client: HubClient;
    instanceId: string;
    isNext: boolean;
    again: string;
  },
): Promise<Sent> {
  const { topicId, term } = receipt;
  const held = { topicId, term, leadKey };
  let lead: string;
  try {
    lead = keepLead(home, { instanceId, ...held });
  } catch (error) {
    throw new Told(
      "dependency-unavailable",
      `The Hub wrote it, but the key of the lead could not be kept here: ${errorName(error)}. ${again}`,
    );
  }
  const { shown = {}, printed } = isNext
    ? await unreadFor(client, held, lead)
    : {};
  const line = JSON.stringify({ ...receipt, lead, ...shown });
  return printed ? { line, printed } : { line };
}

/** What a refusal says. An older Hub knows no call about tasks. */
function refusalIn(
  route: Call["route"],
  view: unknown,
  refusal: Refusal,
): string {
  const { code, reason } = refusal;
  if (route === "task.write" && code === "not-found")
    if (reason !== TOPIC_NOT_HERE)
      return "This Hub does not take tasks yet. Nothing was written.";
  return view === "task" && knowsNoTasks(refusal)
    ? "This Hub does not know tasks yet."
    : hubSaid(code, reason);
}

async function send(call: Call, env: NodeJS.ProcessEnv): Promise<Sent> {
  const home = jigHome(env.JIG_HOME);
  const { whole, instanceId: ownHub, held } = payloadOf(call, home);
  const { client, instanceId } = await reachedHub(env, ownHub);
  const takesLead = whole.act === "create" || whole.act === "lead";
  const again = `Run the same command again with --key ${String(whole.idempotencyKey)}, and it is written once.`;
  if (takesLead)
    try {
      prepareLeads(home);
    } catch (error) {
      throw new Told(
        "dependency-unavailable",
        `Nothing was sent, because the key of the lead has no place here: ${errorName(error)}.`,
      );
    }

  const { route } = call;
  const result = await client.call(route, cliRequest(route, whole));
  if (!result.ok) {
    const { code } = result.error.payload;
    const reason = refusalIn(route, whole.view, result.error.payload);
    const open = route !== "topic.read" && !DECIDED.has(code);
    throw new Told(
      code,
      open ? `${reason} Whether it was written is not known. ${again}` : reason,
    );
  }
  const { payload } = result.reply;
  const line = JSON.stringify(payload);
  if (route === "task.write") return { line };
  if (route !== "topic.write") {
    const shown = payload as TopicCalls["topic.read"]["reply"]["payload"];
    if (
      shown.view !== "answers" ||
      !shown.entries.length ||
      !held ||
      whole.after !== undefined
    )
      return { line };
    return {
      line,
      printed: receivedBy(client, held, shown.through),
    };
  }
  const written = payload as TopicCalls["topic.write"]["reply"]["payload"];
  const { leadKey } = written;
  return leadKey === undefined
    ? { line }
    : leadTaken(
        { ...written, leadKey },
        { home, client, instanceId, isNext: whole.act === "lead", again },
      );
}

const say = (text: string): Promise<void> =>
  new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });

const CANCELLED =
  "The wait was cancelled. Nothing was read, and every answer is kept. Read them with jig topic read answers, or wait again.";
const CANCELS = { SIGINT: 130, SIGTERM: 143 } as const;

/** Waits, prints how it ended, and then says what was received. */
async function wait(
  { lead, numbers, tasks, forMs }: Extract<TopicInvocation, { kind: "wait" }>,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { instanceId, ...held } = leadNamed(jigHome(env.JIG_HOME), lead);
  const own = env.JIG_HUB_INSTANCE_ID;
  if (own !== undefined && own !== instanceId)
    throw new Told(
      "instance-mismatch",
      "Another Hub gave this lead. Nothing was sent.",
    );
  const connect = (signal: AbortSignal): HubClient => {
    const connection = connectHub(
      // No other Hub answers for the one that gave the lead.
      { ...env, JIG_HUB_INSTANCE_ID: instanceId },
      signal,
    );
    if (!("error" in connection)) return connection.client;
    const { code, reason } = connection.error.payload;
    throw new Told(code, reason);
  };
  const cancel = new AbortController();
  let cancelled = 0;
  const stops = Object.entries(CANCELS).map(([name, exit]) => {
    const stop = () => {
      cancelled = exit;
      cancel.abort();
    };
    process.once(name, stop);
    return () => process.off(name, stop);
  });
  const outcome = await waitForAnswers(
    held,
    { numbers, tasks, forMs },
    {
      connect,
      cancelled: cancel.signal,
      began: (untilMs) =>
        console.error(
          `Waiting for your person's answers, until ${isoFromMs(untilMs)} at the latest.`,
        ),
    },
  )
    .catch((error: unknown) => {
      if (!(error instanceof WaitRefused)) throw error;
      throw refusalTold(error.refusal);
    })
    // From here on a signal ends the command as usual, and what was not
    // printed stays unread.
    .finally(() => {
      for (const stop of stops) stop();
    });
  if (!outcome) {
    const { topicId } = held;
    await say(
      `${JSON.stringify({ end: "cancelled", topicId, say: CANCELLED })}\n`,
    );
    return cancelled;
  }
  const { end, shown, through } = outcome;
  await say(`${JSON.stringify(shown)}\n`);
  if (through !== undefined)
    try {
      const client = connect(new AbortController().signal);
      await receivedBy(client, held, through, true)();
    } catch (error) {
      if (!(error instanceof Told)) throw error;
      const { code, message: reason } = error;
      console.error(`${code}: ${reason}`);
      const lost = endOf({ code, reason });
      return lost ? WAIT_EXITS[lost] : viewerExit(code);
    }
  return WAIT_EXITS[end];
}

export async function runTopic(
  family: TopicFamily,
  argv: readonly string[],
  env = process.env,
): Promise<number> {
  let code: Code = "internal-defect";
  let reason = "The command failed on this machine.";
  try {
    const parsed = parseTopicArgs(family, argv);
    if (parsed.kind === "help") {
      await say(parsed.text);
      return 0;
    }
    if (parsed.kind === "invalid")
      throw new Told("invalid-request", parsed.reason);
    if (parsed.kind === "person")
      throw new Told("outside-scope", PERSON_REQUIRED);
    if (parsed.kind === "wait") return await wait(parsed, env);
    const { line, printed } = await send(parsed, env);
    await say(`${line}\n`);
    await printed?.();
    return 0;
  } catch (error) {
    if (error instanceof Told) ({ code, message: reason } = error);
  }
  console.error(`${code}: ${reason}`);
  return viewerExit(code);
}
