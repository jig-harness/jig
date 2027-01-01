// Scope: how `jig topic`, `jig decision` and `jig task` read their command line. The Hub's
// own shapes check every value; here is only what a command line adds.
import { parseArgs } from "node:util";
import {
  MAX_OPEN_QUESTIONS,
  MAX_OPEN_TASKS,
  type TopicCalls,
} from "@jig/protocol/topic-calls";

const TOPIC_USAGE = `Usage: jig topic <read|write|wait> <what> [options]

  read find [--title <text>] [--after <mark>]
  read resume <topicId> [--since <revision>]
  read brief <topicId>
  read history <topicId> [--after <revision>] [--limit <number>]
  read question <topicId> <number>
  read task <topicId> <number>
  read answers --lead <name> [--after <revision>]
  write create --title <title> [--file <file>] [--first-decision <number>]
      [--first-task <number>] [--key <key>]
  write lead <topicId> --revision <revision> [--key <key>]
  write brief --lead <name> --revision <revision> --file <file> [--key <key>]
  write journal --lead <name> --revision <revision> --file <file> [--key <key>]
  write report --lead <name> --revision <revision> --file <file> [--key <key>]
  wait [<number or name>...] --lead <name> [--for <minutes>]

A topic holds one piece of work: its brief, its history, its questions and its tasks. It belongs to the
person who made the token, and only that person sees it. Start with read resume, which is
short. When you go on, name the revision you last read with --since.
A find that says "more" has not looked at every topic, even if it found none. Run it again with
--after and the mark that it gives as "next".

read answers prints what the person answered and said since you last read it, and then tells the
Hub that you have it. An answer that "changes" an earlier one takes its place. An
"explain" asks for an explanation of the question: give it where you talk with them.
A "task-done" says that the person did a task, on their word alone, and "task-words" is what they
wrote about one. If "more" is true, run it again. Use --after to see answers after a revision without marking them received.

wait stands until your person has said something, and nothing else runs meanwhile. Start it as the last
thing you do, when you can go no further without an answer. Do not read in a loop:
  jig topic wait --lead lead-0123456789abcdef
It ends three minutes after the last thing they said, so that several in a row come back together. Name
the questions and tasks that you need, such as wait D3 D4 T2, if you can go on without the others.
A number alone is a question. Then it ends as soon as none of them is open, with 0 when there is something to act on and with 20 when there is
nothing new on those. What was said to others then stays unread, and "say"
tells you how to read it. It ends at the latest shortly before the token does, after a day,
or after --for minutes. A Hub that is away for a while does not end it. Its one line of JSON
has "end", "say" with what to do next, and in "entries" what you have not read. The
Hub then counts them as read, as after read answers. The exit code tells you how the wait ended,
and "answered" stands for a message and a request for an explanation too:
  0   answered          20  questions-ended    21  time-limit
  22  lead-lost         23  access-lost        130 or 143  cancelled
If another session takes the lead between reading the answers and confirming receipt, the printed
line can say "answered" while the command exits with 22.
2, 3, 4, 5 and 6 are refusals, on standard error. An answer that comes later is kept.

A new session goes on with a topic like this: read resume, then write lead with the revision that
it shows. Its reply has the name of the lead. If there are answers that no session has read yet, it
has the first hundred, in "answers": act on them first. If there are more, "say" names the command
that reads the rest. What earlier sessions did is in read history. The
session before can write nothing any more. So write down what you decided and what comes next, in the
journal and in the brief, before you wait or end: the next session knows only what stands there.

Every write names the revision you read. Create and lead print the name of a lead, such as
lead-0123456789abcdef. Name it with --lead. Its key stays in a file that only this account can
open. Taking the lead ends the lead of the session before.

--file takes a file, or - for standard input. A journal entry is plain text of up to 4,000
characters. A brief is JSON of up to 6,000 characters:
{"nextAct":"…","owed":"…","running":"…","cautions":"…"}

--first-decision and --first-task give the numbers that the first question and the first task get,
for a topic that goes on from another record. No number is ever used twice.

A topic with its first brief, as a whole:
  echo '{"nextAct":"Measure the wall","owed":"","running":"","cautions":""}' |
    jig topic write create --title "Where the shelf goes" --file -

write report records what your person answered where you talk with them, so that they need not
answer again in Jig. They are told that you reported it, and can change it. A report is JSON:
  {"quote":"D3 left, and your recommendation for D4.",
   "answers":[{"number":3,"version":1,"option":"a"},{"number":4,"version":1,"option":"b"}]}
"quote" is their message as they wrote it, up to 4,000 characters. If they pressed an option in your
own dialog instead, write "pressed":true in its place. "version" is the version you asked, which is 1
until you revise the question, and "option" its id. If the message does not say which option they
mean, leave that question out: it goes on waiting for them in Jig. Report only what your person
said to you, never what you conclude yourself. "left" names the questions that keep waiting, and
why: one that is protected, or already answered, takes no report.

A topic outlives the token that made it. When that token has ended, your person chooses the topic
for the next one, in Jig under Jig tokens.

Without --key each write gets a new request key. If the outcome is unknown, the command prints
the key. Run the same command again with it, and the write happens once.
Leave out passwords and personal details. Each reply is one line of JSON.
Set JIG_HUB_URL and JIG_HUB_TOKEN. The token has to be one that a person made for an agent.
The Hub has to run a release that serves topics. Before that release, its administrator lets it
serve the storage release (schema 14, several texts in one log entry) and takes a backup. After
the first topic the Hub can go back to that storage release and to none before it.
`;

/** A question that the Hub takes as it stands. A test sends it. */
const DECISION_EXAMPLE = `[
  {
    "wording": {
      "schema": "parked-decision/v1",
      "class": "design",
      "call": {
        "id": "Q1",
        "question": "On which wall does the shelf go?",
        "options": [
          { "id": "a", "name": "Left wall", "summary": "Close to the desk.",
            "pay": ["It hides the switch."], "reversible": true },
          { "id": "b", "name": "Right wall", "summary": "Free on its whole length.",
            "pay": ["It is further away."], "reversible": true }
        ],
        "recommended": "b",
        "why": "The switch stays free."
      },
      "steps": ["Choose a wall."],
      "alreadyDone": "Both walls were measured."
    },
    "holdsUp": ["Buying the brackets"],
    "stopped": false,
    "effects": { "a": "The switch moves first.", "b": "The brackets are bought." }
  }
]`;

const DECISION_USAGE = `Usage: jig decision ask --lead <name> --revision <revision> --file <file> [--key <key>]

Asks the topic's owner one to five questions. They get their numbers together, or none does.
The owner answers signed in to Jig, or where they talk with you. Then tell Jig what they said, with
jig topic write report. Wait for the answer with jig topic wait, or read it with
jig topic read answers. The Hub may protect a question, whatever you say.

--file takes a file, or - for standard input, with a JSON list of questions. This is a whole one:
${DECISION_EXAMPLE}
The question is one line that ends with "?". Give two options or more. "recommended" names one
of them by its id, and "effects" says for each id what happens then. "holdsUp" is what waits for
the answer, and "stopped" says whether named work stands still because of it.
The classes scope, next-item, design and naming are ordinary. A question of any other class is
protected, and so is one with an option whose "reversible" is false or left out. dueAtMs, device
("phone" or "computer"), act and combinedOptions may be added beside "effects".

jig topic --help explains --lead, --revision and --key.
`;

/** A task that the Hub takes as it stands. A test sends it. */
const TASK_EXAMPLE = `{
  "title": "Put the new key into the vault",
  "steps": [
    "Open https://vault.example.com/keys and press New key.",
    "Name it shelf-reader, and paste the key there. Never paste it into Jig or a chat."
  ],
  "place": "The vault, signed in as yourself",
  "minutes": 5,
  "check": "The list shows shelf-reader with today's date.",
  "holdsUp": ["Switching the old key off"],
  "stopped": true,
  "device": "computer"
}`;

const TASK_USAGE = `Usage: jig task <add|revise|reopen|withdraw> [options]

  add --lead <name> --revision <revision> --file <file> [--blocks <names>] [--after <names>]
      [--key <key>]
  revise <number> --lead <name> --revision <revision> --file <file> [--key <key>]
  reopen <number> --lead <name> --revision <revision> --reason <text> [--key <key>]
  withdraw <number> --lead <name> --revision <revision> [--key <key>]

Hands the topic's owner something that only a person can do. It stands under Tasks in their Inbox
until they say there that it is done. That is their word: Jig checks nothing, and no command says
it for them. Wait with jig topic wait T2, or read it with jig topic read answers.

--file takes a file, or - for standard input, with the task as JSON. This is a whole one:
${TASK_EXAMPLE}
"title" and "steps" are needed, and what else you leave out is shown as not stated. A step is plain
text of up to 512 characters. An address that begins with https:// becomes a link that shows the
whole address. Nothing in a step is ever run. "device" is "phone" if a phone is enough, and else
"computer". "holdsUp" is what stands still until then, and "stopped" says whether named work stands
still because of it. dueAtMs may be added.
Never ask for a password, a key or a token. Say where the person puts it. The Hub refuses words
that hold something in the form of a token.

--blocks names the open questions and tasks that wait for this one, such as D4,T3. They can be
answered or done once it is done. --after names what this one waits for.

revise replaces the words of an open task. Whoever has the old ones open is told, and can't say
of those that it is done. reopen is for a task that they said is done when you looked and it is
not. Its reason stands on the task: "The old key still works, so step 3 is not done." Both words
stay in the history. An open question that waited for the task waits again. An answer already given
stays. withdraw is for a task that nobody has to do any more. What waited for it is free.

jig topic --help explains --lead, --revision and --key.
`;

type Payload = Record<string, unknown>;
export type TopicInvocation =
  | { readonly kind: "help"; readonly text: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "person" }
  | {
      readonly kind: "wait";
      readonly lead: string;
      readonly numbers?: readonly number[];
      readonly tasks?: readonly number[];
      readonly forMs?: number;
    }
  | {
      readonly kind: "call";
      readonly route: keyof TopicCalls;
      readonly payload: Payload;
      /** The name of the kept lead to write with. */
      readonly lead?: string;
      /** The file to read, and the field that it fills. */
      readonly file?: { readonly path: string; readonly field: string };
    };

const options = {
  help: { type: "boolean", short: "h" },
  title: { type: "string" },
  since: { type: "string" },
  after: { type: "string" },
  limit: { type: "string" },
  "first-decision": { type: "string" },
  "first-task": { type: "string" },
  revision: { type: "string" },
  lead: { type: "string" },
  file: { type: "string" },
  key: { type: "string" },
  for: { type: "string" },
  blocks: { type: "string" },
  reason: { type: "string" },
} as const;
type Flag = Exclude<keyof typeof options, "help">;

const FIELDS: Partial<Record<Flag, string>> = {
  title: "title",
  key: "idempotencyKey",
  since: "since",
  after: "after",
  limit: "limit",
  revision: "revision",
  "first-decision": "firstDecision",
  "first-task": "firstTask",
  blocks: "blocks",
  reason: "reason",
};

interface Command {
  readonly route: keyof TopicCalls;
  readonly fixed: Payload;
  readonly words?: readonly string[];
  readonly needs?: readonly Flag[];
  readonly may?: readonly Flag[];
  /** The field that `--file` fills. */
  readonly file?: string;
}
const WAIT: Command = {
  route: "topic.wait",
  fixed: {},
  needs: ["lead"],
  may: ["for"],
};
const MINUTE_MS = 60_000;
const MAX_WAIT_MINUTES = 24 * 60;
const LED = ["lead", "revision", "file"] as const;

const COMMANDS: Readonly<Record<string, Command>> = {
  "topic read find": {
    route: "topic.read",
    fixed: { view: "find" },
    may: ["title", "after"],
  },
  "topic read resume": {
    route: "topic.read",
    fixed: { view: "resume" },
    words: ["topicId"],
    may: ["since"],
  },
  "topic read brief": {
    route: "topic.read",
    fixed: { view: "brief" },
    words: ["topicId"],
  },
  "topic read history": {
    route: "topic.read",
    fixed: { view: "history" },
    words: ["topicId"],
    may: ["after", "limit"],
  },
  "topic read question": {
    route: "topic.read",
    fixed: { view: "question" },
    words: ["topicId", "number"],
  },
  "topic read task": {
    route: "topic.read",
    fixed: { view: "task" },
    words: ["topicId", "number"],
  },
  "topic read answers": {
    route: "topic.read",
    fixed: { view: "answers" },
    needs: ["lead"],
    may: ["after"],
  },
  "topic write create": {
    route: "topic.write",
    fixed: { act: "create" },
    needs: ["title"],
    may: ["file", "first-decision", "first-task", "key"],
    file: "brief",
  },
  "topic write lead": {
    route: "topic.write",
    fixed: { act: "lead" },
    words: ["topicId"],
    needs: ["revision"],
    may: ["key"],
  },
  "topic write brief": {
    route: "topic.write",
    fixed: { act: "brief" },
    needs: LED,
    may: ["key"],
    file: "brief",
  },
  "topic write journal": {
    route: "topic.write",
    fixed: { act: "journal" },
    needs: LED,
    may: ["key"],
    file: "text",
  },
  "topic write report": {
    route: "topic.write",
    fixed: { act: "report" },
    needs: LED,
    may: ["key"],
    file: "report",
  },
  "decision ask": {
    route: "decision.ask",
    fixed: {},
    needs: LED,
    may: ["key"],
    file: "questions",
  },
  "task add": {
    route: "task.write",
    fixed: { act: "add" },
    needs: LED,
    may: ["blocks", "after", "key"],
    file: "task",
  },
  "task revise": {
    route: "task.write",
    fixed: { act: "revise" },
    words: ["number"],
    needs: LED,
    may: ["key"],
    file: "task",
  },
  "task reopen": {
    route: "task.write",
    fixed: { act: "reopen" },
    words: ["number"],
    needs: ["lead", "revision", "reason"],
    may: ["key"],
  },
  "task withdraw": {
    route: "task.write",
    fixed: { act: "withdraw" },
    words: ["number"],
    needs: ["lead", "revision"],
    may: ["key"],
  },
};

/** What only the person does, signed in. No command here ever does it. */
const PERSONS =
  /^(?:topic (?:write )?(?:share|unshare|done|archive|reopen|freeze|delete|answer)|decision (?:answer|authorize|approve)|task (?:done|finish|tick))$/;

const invalid = (reason: string): TopicInvocation => ({
  kind: "invalid",
  reason,
});
const number = (value: string | undefined): unknown =>
  value !== undefined && /^\d{1,16}$/.test(value) ? Number(value) : null;
/** The number in a name such as T3 or D3, where the command says which it is. */
const numberIn = (
  name: string | undefined,
  letter: "D" | "T",
): string | undefined => (name?.startsWith(letter) ? name.slice(1) : name);

const read = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    options,
    allowPositionals: true,
    tokens: true,
  });

type Parsed = ReturnType<typeof read>;

/** The options that this command misses, or whether something is there that it
 * does not take. */
function misfit(
  { words = [], needs = [], may = [] }: Command,
  rest: readonly string[],
  { values, tokens }: Parsed,
): string | undefined {
  const missing = needs.filter((flag) => values[flag] === undefined);
  if (missing.length) return `Give --${missing.join(" and --")} too.`;
  const given = tokens.flatMap((token) =>
    token.kind === "option" ? [token.name as Flag] : [],
  );
  return rest.length !== words.length ||
    new Set(given).size !== given.length ||
    given.some((flag) => !needs.includes(flag) && !may.includes(flag))
    ? "The command has a missing, extra or repeated argument."
    : undefined;
}

type Reads = (value: string) => unknown;
const asText: Reads = (value) => value;
const asNames: Reads = (value) => value.split(",").map((name) => name.trim());
/** How the options are read that hold no number. */
const READ_AS: Partial<Record<Flag, Reads>> = {
  title: asText,
  key: asText,
  reason: asText,
  blocks: asNames,
};
/** A task comes after others, a search goes on after a mark, and a history
 * after a revision. */
function afterOf(route: Command["route"], view: unknown): Reads {
  if (route === "task.write") return asNames;
  return view === "find" ? asText : number;
}

function payloadOf(
  { route, fixed, words = [] }: Command,
  rest: readonly string[],
  values: Parsed["values"],
): Payload {
  const payload: Payload = { ...fixed };
  const letter = route === "task.write" || fixed.view === "task" ? "T" : "D";
  const read = { ...READ_AS, after: afterOf(route, fixed.view) };
  for (const [index, field] of words.entries())
    payload[field] =
      field === "number" ? number(numberIn(rest[index], letter)) : rest[index];
  for (const [flag, field] of Object.entries(FIELDS)) {
    const value = values[flag as Flag];
    if (value !== undefined)
      payload[field] = (read[flag as Flag] ?? number)(value);
  }
  if (route !== "topic.read") payload.idempotencyKey ??= crypto.randomUUID();
  return payload;
}

/** `jig topic wait`, which names any number of questions, or none. */
function parseWait(rest: readonly string[], parsed: Parsed): TopicInvocation {
  const see = "See jig topic --help.";
  const wrong = misfit({ ...WAIT, words: rest }, rest, parsed);
  if (wrong) return invalid(`${wrong} ${see}`);
  const { lead = "", for: minutes } = parsed.values;
  const named = (letter: "D" | "T") => [
    ...new Set(
      rest
        .filter((one) => one.startsWith("T") === (letter === "T"))
        .map((one) => Number(one.replace(letter, ""))),
    ),
  ];
  const [numbers, tasks] = [named("D"), named("T")];
  if (
    rest.some((one) => !/^[DT]?[1-9]\d{0,8}$/.test(one)) ||
    numbers.length > MAX_OPEN_QUESTIONS ||
    tasks.length > MAX_OPEN_TASKS
  )
    return invalid(
      `wait takes the numbers of up to ${MAX_OPEN_QUESTIONS} questions, as jig decision ask printed them, and the names of tasks, such as T2. ${see}`,
    );
  const forMs = Number(minutes) * MINUTE_MS;
  if (
    minutes !== undefined &&
    (!/^[1-9]\d{0,3}$/.test(minutes) || Number(minutes) > MAX_WAIT_MINUTES)
  )
    return invalid(`--for takes 1 to ${MAX_WAIT_MINUTES} minutes. ${see}`);
  return {
    kind: "wait",
    lead,
    ...(numbers.length ? { numbers } : {}),
    ...(tasks.length ? { tasks } : {}),
    ...(minutes === undefined ? {} : { forMs }),
  };
}

export type TopicFamily = "topic" | "decision" | "task";
const USAGES: Readonly<Record<TopicFamily, string>> = {
  topic: TOPIC_USAGE,
  decision: DECISION_USAGE,
  task: TASK_USAGE,
};

export function parseTopicArgs(
  family: TopicFamily,
  argv: readonly string[],
): TopicInvocation {
  const see = `See jig ${family} --help.`;
  let parsed: Parsed;
  try {
    parsed = read(argv);
  } catch {
    return invalid(`Unknown option or missing option value. ${see}`);
  }
  const { values, positionals } = parsed;
  if (values.help || argv.length === 0 || positionals[0] === "help")
    return { kind: "help", text: USAGES[family] };
  const words = [family, ...positionals];
  if ([2, 3].some((count) => PERSONS.test(words.slice(0, count).join(" "))))
    return { kind: "person" };
  if (words[0] === "topic" && words[1] === "wait")
    return parseWait(words.slice(2), parsed);
  const named = family === "topic" ? 3 : 2;
  const name = words.slice(0, named).join(" ");
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) return invalid(`Unknown command. ${see}`);

  const rest = words.slice(named);
  const wrong = misfit(command, rest, parsed);
  if (wrong) return invalid(`${wrong} ${see}`);
  return {
    kind: "call",
    route: command.route,
    payload: payloadOf(command, rest, values),
    ...(values.lead === undefined ? {} : { lead: values.lead }),
    ...(values.file === undefined || command.file === undefined
      ? {}
      : { file: { path: values.file, field: command.file } }),
  };
}
