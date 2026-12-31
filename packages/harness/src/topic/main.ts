// Scope: `jig topic` and `jig decision`, by which an agent's session keeps a
// topic in the Hub and asks its owner. A lead's key goes from the Hub into its
// file and from there to the Hub, and into nothing that this program prints.
import { closeSync, openSync, readSync } from "node:fs";
import { viewerExit } from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import {
  MAX_ASK_BYTES,
  PERSON_REQUIRED,
  type TopicCalls,
  topicPayloadProblem,
} from "@jig/protocol/topic-calls";
import { cliRequest } from "../hub/arguments.ts";
import { connectHub } from "../hub/client.ts";
import { jigHome } from "../record.ts";
import { errorName } from "../refusal.ts";
import { parseTopicArgs, type TopicInvocation } from "./arguments.ts";
import { keepLead, keptLead, prepareLeads } from "./lead-file.ts";

type Call = Extract<TopicInvocation, { kind: "call" }>;
type Code = ErrorEnvelope["payload"]["code"];

/** What helps after a refusal of the token itself. The Hub refuses it before it
 * looks at the call, so it can't name what the session needs next. */
const TOKEN_ENDED =
  "Ask your person for a new one: in Jig, under Jig tokens, for An agent I talk to. A topic goes on only if they choose it there. Then set JIG_HUB_TOKEN.";
const hubSaid = (code: Code, reason: string) =>
  code === "token-revoked" ? `${reason}. ${TOKEN_ENDED}` : reason;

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
  try {
    return JSON.parse(text);
  } catch {
    throw new Told("invalid-request", "--file is not valid JSON.");
  }
}

/** The whole payload, with the lead that the file keeps. */
function payloadOf({ route, payload, lead, file }: Call, home: string) {
  const whole = { ...payload };
  if (file) whole[file.field] = fileValue(file);
  let instanceId: string | undefined;
  if (lead !== undefined) {
    const kept = keptLead(home, lead);
    if (typeof kept === "string") throw new Told("invalid-request", kept);
    const { topicId, term, leadKey } = kept;
    Object.assign(whole, { topicId, term, leadKey });
    ({ instanceId } = kept);
  }
  const problem = topicPayloadProblem(route, whole);
  if (problem !== undefined)
    throw new Told(
      "invalid-request",
      `Nothing was sent. The value at ${problem} is missing, too long or not of its kind.`,
    );
  return { whole, instanceId };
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
]);

async function send(call: Call, env: NodeJS.ProcessEnv): Promise<string> {
  const home = jigHome(env.JIG_HOME);
  const { whole, instanceId: ownHub } = payloadOf(call, home);
  const connection = connectHub(env, new AbortController().signal);
  if ("error" in connection)
    throw new Told(
      connection.error.payload.code,
      connection.error.payload.reason,
    );
  const hello = await connection.client.hello();
  if (!hello.ok)
    throw new Told(
      hello.error.payload.code,
      hubSaid(hello.error.payload.code, hello.error.payload.reason),
    );
  const { instanceId } = hello.reply.payload;
  if (ownHub !== undefined && ownHub !== instanceId)
    throw new Told(
      "instance-mismatch",
      "Another Hub gave this lead. Nothing was sent.",
    );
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
  const result = await connection.client.call(route, cliRequest(route, whole));
  if (!result.ok) {
    const { code, reason: said } = result.error.payload;
    const reason = hubSaid(code, said);
    const open = route !== "topic.read" && !DECIDED.has(code);
    throw new Told(
      code,
      open ? `${reason} Whether it was written is not known. ${again}` : reason,
    );
  }
  const { payload } = result.reply;
  if (route !== "topic.write") return JSON.stringify(payload);
  const { leadKey, ...receipt } =
    payload as TopicCalls["topic.write"]["reply"]["payload"];
  if (leadKey === undefined) return JSON.stringify(receipt);
  const { topicId, term } = receipt;
  try {
    const lead = keepLead(home, { instanceId, topicId, term, leadKey });
    return JSON.stringify({ ...receipt, lead });
  } catch (error) {
    throw new Told(
      "dependency-unavailable",
      `The Hub wrote it, but the key of the lead could not be kept here: ${errorName(error)}. ${again}`,
    );
  }
}

const say = (text: string): Promise<void> =>
  new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });

export async function runTopic(
  family: "topic" | "decision",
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
    await say(`${await send(parsed, env)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof Told) ({ code, message: reason } = error);
  }
  console.error(`${code}: ${reason}`);
  return viewerExit(code);
}
