/**
 * The program that observes how the code of one past revision treats a
 * setting. It runs only inside the confined runner, staged beside that code
 * as `probe/main.ts`, with the code itself under `repo/` at its own paths.
 *
 * It is told which function reads the setting's section, what that section
 * holds in each run and, where the host has one, which adapter shows what a
 * consumer does with the result. It prints one answer and judges nothing. A
 * setting that cannot be observed has a problem in words instead of runs, so
 * one broken module takes nothing from the others.
 *
 * Every run is a process of its own with an empty directory of its own, so
 * nothing the past code remembers, patches or writes reaches another run. The
 * process that asks for them loads none of that code and writes the answer.
 * It takes a run's result only from a line with the mark it gave that run, so
 * a module that prints, or ends the process before it was asked, gives none.
 *
 * Past code still shares a process with the few lines that report on it. Code
 * written to deceive can lie about its own result, and nothing here rules
 * that out. This observes code that was written to work. The host also reads
 * the whole answer as untrusted data.
 *
 * What that code says is handed over as whole lines. Only the host knows the
 * values that may not leave, and a line cut here could end inside one, where
 * the host no longer finds it.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** One setting, as the program is asked about it. */
export interface ProbedSetting {
  name: string;
  /** The function that reads the section, by repository path and export. */
  read: { file: string; name: string };
  /** The section in each run; `null` leaves it out of the machine file. */
  sections: (Record<string, unknown> | null)[];
  /** Who uses what was read, and the staged adapter that calls it. */
  consumer: { file: string; name: string; adapter: string } | null;
}

export interface ProbeRequest {
  settings: ProbedSetting[];
}

/** What one run came to. */
export interface ProbeRun {
  accepted: boolean;
  /** The reader's own words when it refused the section. */
  refusal: string | null;
  /** What the reader passes on; `null` when it refused. */
  effective: unknown;
  /** What the consumer did, in a few words; `null` when none was asked. */
  behavior: string | null;
}

export type ProbeResult =
  | { name: string; runs: ProbeRun[] }
  | { name: string; problem: string };

export interface ProbeAnswer {
  version: 1;
  settings: ProbeResult[];
}

/** What the process of one run is asked. */
interface RunRequest extends Pick<ProbedSetting, "read" | "consumer"> {
  mark: string;
  section: Record<string, unknown> | null;
}

type RunResult = { run: ProbeRun } | { problem: string };

type Callable = (...given: unknown[]) => unknown;
/** Calls `consumer` with the settings a reader passed on, and says what it did. `directory` is empty and the run's own. */
type Observe = (
  consumer: Callable,
  settings: unknown,
  directory: string,
) => unknown;

const STAGED = join(import.meta.dir, "..");
const SCRATCH = "/scratch";
/** The most characters of one line. A longer one is left out, never cut. */
const MOST_LINE = 1_000;
const TOO_LONG = "a line too long or without an end";
/** How much of what a run writes to standard error is kept, which is more than one line may have. */
const MOST_WRITTEN = 16 * 1_024;
/** How long a pipe of a run that has ended may stay open: a process it started can hold it for ever. */
const PIPE_MS = 1_000;
/** How deep a value that is passed on may nest. */
const MOST_LEVELS = 50;
/** The argument of a process that makes one run. */
const ONE_RUN = "--one-run";

// Taken before any past code is loaded, which may replace them.
const { parse, stringify } = JSON;

const textOf = (said: unknown): string =>
  said instanceof Error ? said.message : String(said ?? "");

/** The first line of what was thrown or said. */
function words(said: unknown): string {
  const line = textOf(said)
    .trim()
    .replace(/\n[\s\S]*/, "")
    .replace(/\p{Cc}+/gu, " ");
  return line.length > MOST_LINE ? TOO_LONG : line || "no words";
}

/** Why a setting cannot be observed. */
class Problem extends Error {}

/** A problem's words, which are lines already, or the first line of anything else. */
const problemIn = (error: unknown): string =>
  error instanceof Problem ? error.message : words(error);

/** What `step` gives, with what it throws as a problem that says where. */
async function during<T>(where: string, step: () => T): Promise<Awaited<T>> {
  try {
    return await step();
  } catch (error) {
    throw error instanceof Problem
      ? error
      : new Problem(`${where}: ${words(error)}`);
  }
}

async function exported(path: string, name: string): Promise<Callable> {
  const module: Record<string, unknown> = await during(
    `${path} did not load`,
    () => import(join(STAGED, path)),
  );
  const found = module[name];
  if (typeof found !== "function")
    throw new Problem(`${path} exports no function ${name}`);
  return found as Callable;
}

/** Whether `value` is an object with nothing but fields, as JSON has them. */
function isPlain(value: object): value is Record<string, unknown> {
  const of: unknown = Object.getPrototypeOf(value);
  return (
    (of === Object.prototype || of === null) &&
    Object.getOwnPropertySymbols(value).length === 0
  );
}

/** The end for a value JSON would drop, or write as another one. */
function unfaithful(reader: string, path: readonly string[]): never {
  const place = path.length === 0 ? "" : `at ${words(path.join("."))} `;
  throw new Problem(
    `${reader} passes on a value ${place}that JSON cannot hold`,
  );
}

const SCALAR_TYPES = new Set(["string", "boolean"]);
const isScalar = (value: unknown): boolean =>
  value === null ||
  SCALAR_TYPES.has(typeof value) ||
  (typeof value === "number" && Number.isFinite(value));

const cannotHold = (value: unknown, path: readonly string[]): boolean =>
  typeof value !== "object" || value === null || path.length >= MOST_LEVELS;

function objectIn(
  value: object,
  reader: string,
  path: readonly string[],
): unknown {
  if (!isPlain(value)) return unfaithful(reader, path);
  const at = (key: string, item: unknown) =>
    plain(item, reader, [...path, key]);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, at(key, item)]),
  );
}

/**
 * `value` as JSON holds it, or a problem for one it cannot: a set, a date, a
 * function and the like would come out empty or as something else, and two of
 * them would look alike. A field that is undefined counts as one that is not
 * there, which is how a reader leaves one out.
 */
function plain(
  value: unknown,
  reader: string,
  path: readonly string[] = [],
): unknown {
  if (isScalar(value)) return value;
  if (cannotHold(value, path)) return unfaithful(reader, path);
  return Array.isArray(value)
    ? Array.from(value, (item, i) => plain(item, reader, [...path, String(i)]))
    : objectIn(value as object, reader, path);
}

/** The envelope a reader may put its settings or its refusal in. */
interface Envelope {
  ok?: unknown;
  value?: unknown;
  failure?: { reason?: unknown };
}

/** What a reader answered: its words of refusal, or the settings it passes on. */
function answered(answer: unknown): { refusal: string } | { passed: unknown } {
  const { ok, value, failure }: Envelope = Object(answer);
  if (ok === false) return { refusal: words(failure?.reason) };
  return { passed: ok === true ? value : answer };
}

/** What the consumer does with settings, in a few words; `null` when there is none to ask. */
async function behaviorOf(
  consumer: ProbedSetting["consumer"],
  settings: unknown,
): Promise<string | null> {
  if (consumer === null) return null;
  const { file, name, adapter } = consumer;
  const used = await exported(join("repo", file), name);
  const observe = (await exported(adapter, "observe")) as Observe;
  const directory = join(process.cwd(), "consumer");
  mkdirSync(directory);
  return words(
    await during(`${name} threw`, () => observe(used, settings, directory)),
  );
}

/** One run: the section as it is read, and what comes of it. */
async function runOf({
  read,
  consumer,
  section,
}: RunRequest): Promise<ProbeRun> {
  const { file, name } = read;
  const reader = await exported(join("repo", file), name);
  const answer = answered(
    await during(`${name} threw`, () => reader(section ?? undefined)),
  );
  if ("refusal" in answer)
    return { accepted: false, ...answer, effective: null, behavior: null };
  const { passed } = answer;
  return {
    accepted: true,
    refusal: null,
    effective: plain(passed ?? null, name),
    behavior: await behaviorOf(consumer, passed),
  };
}

/** The process of one run. It is ended once its answer is read, whatever the past code left open. */
async function oneRun(): Promise<void> {
  const request: RunRequest = parse(await Bun.stdin.text());
  let result: RunResult;
  try {
    result = { run: await runOf(request) };
  } catch (error) {
    result = { problem: problemIn(error) };
  }
  await Bun.write(Bun.stdout, `\n${request.mark}${stringify(result)}\n`);
}

/**
 * Read `output` until it ends, `enough` is in it, or the process that had it
 * has been `gone` for a while. Then it is let go of, so this process can end
 * whatever still holds the other side. `whole` says whether it ended by itself.
 */
async function readPipe(
  output: ReadableStream<Uint8Array>,
  gone: Promise<unknown>,
  add: (text: string) => "more" | "enough",
): Promise<{ whole: boolean }> {
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let whole = true;
  const letGo = async () => {
    whole = false;
    await reader.cancel();
  };
  void gone.then(() => setTimeout(letGo, PIPE_MS).unref());
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { whole };
    if (add(decoder.decode(value, { stream: true })) === "enough")
      await letGo();
  }
}

/** The text after `mark` on the first line that has it, as soon as that line is whole; `null` when the output ends without one. */
async function marked(
  output: ReadableStream<Uint8Array>,
  gone: Promise<unknown>,
  mark: string,
): Promise<string | null> {
  let printed = "";
  let found: string | null = null;
  await readPipe(output, gone, (text) => {
    printed += text;
    const at = printed.indexOf(`\n${mark}`) + 1;
    const end = at === 0 ? -1 : printed.indexOf("\n", at);
    if (end < 0) return "more";
    found = printed.slice(at + mark.length, end);
    return "enough";
  });
  return found;
}

const finished = (whole: boolean, all: boolean): boolean => whole && all;

const emptyCut = (lines: string, written: string): boolean =>
  lines.trim() === "" && written.trim() !== "";

/** The whole lines that `output` begins with, or that its first one has no end. All of it is read, so nobody who writes to it has to wait. */
async function linesOf(
  output: ReadableStream<Uint8Array>,
  gone: Promise<unknown>,
): Promise<string> {
  let written = "";
  let all = true;
  const { whole } = await readPipe(output, gone, (text) => {
    all &&= written.length < MOST_WRITTEN;
    if (all) written += text;
    return "more";
  });
  if (finished(whole, all)) return written;
  const lines = written.slice(0, written.lastIndexOf("\n") + 1);
  return emptyCut(lines, written) ? TOO_LONG : lines;
}

let runs = 0;

/** Make one run in a process and a directory of its own. */
async function run(
  { read, consumer }: ProbedSetting,
  section: RunRequest["section"],
): Promise<ProbeRun> {
  runs += 1;
  const directory = join(SCRATCH, `run-${runs}`);
  mkdirSync(directory);
  const mark = `${crypto.randomUUID()} `;
  const request: RunRequest = { mark, read, consumer, section };
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      import.meta.path,
      ONE_RUN,
    ],
    {
      cwd: directory,
      env: { ...process.env, HOME: directory, TMPDIR: directory },
      stdin: Buffer.from(stringify(request)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const said = linesOf(child.stderr, child.exited);
  const answer = await marked(child.stdout, child.exited, mark);
  if (answer !== null) child.kill("SIGKILL");
  const status = await child.exited;
  await during("a run's directory could not be cleared", () =>
    rmSync(directory, { recursive: true, force: true }),
  );
  if (answer === null)
    throw new Problem(
      `a run ended without an answer (status ${status}): ${words(await said)}`,
    );
  const result: RunResult = await during("a run's answer is not JSON", () =>
    parse(answer),
  );
  if ("problem" in result) throw new Problem(result.problem);
  return result.run;
}

/** Every run of a setting, one after another: they share one processor, so more at once gain nothing. Only a `Problem` is the setting's own. */
async function resultOf(setting: ProbedSetting): Promise<ProbeResult> {
  const { name, sections } = setting;
  try {
    const made: ProbeRun[] = [];
    for (const section of sections) made.push(await run(setting, section));
    return { name, runs: made };
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    return { name, problem: error.message };
  }
}

/** The caller is the reader in settings-behavior.ts and no one else, so a request that has settings is whole. */
const isRequest = (value: unknown): value is ProbeRequest =>
  typeof value === "object" && value !== null && "settings" in value;

async function main(): Promise<void> {
  const request: unknown = parse(await Bun.stdin.text());
  if (!isRequest(request)) throw new Problem("the request names no setting");
  const settings: ProbeResult[] = [];
  for (const setting of request.settings)
    settings.push(await resultOf(setting));
  const answer: ProbeAnswer = { version: 1, settings };
  await Bun.write(Bun.stdout, stringify(answer));
}

if (import.meta.main)
  await (process.argv.includes(ONE_RUN) ? oneRun() : main());
