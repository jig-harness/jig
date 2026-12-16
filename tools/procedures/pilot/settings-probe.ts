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
const MOST_WORDS = 160;
/** How deep a value that is passed on may nest. */
const MOST_LEVELS = 50;
/** The argument of a process that makes one run. */
const ONE_RUN = "--one-run";

// Taken before any past code is loaded, which may replace them.
const { parse, stringify } = JSON;

const textOf = (said: unknown): string =>
  said instanceof Error ? said.message : String(said ?? "");

/** The first line of what was thrown or said, cut short. */
const words = (said: unknown): string =>
  textOf(said)
    .trim()
    .replace(/\n[\s\S]*/, "")
    .replace(/\p{Cc}+/gu, " ")
    .slice(0, MOST_WORDS) || "no words";

/** Why a setting cannot be observed. */
class Problem extends Error {}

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
  const place = path.length === 0 ? "" : `at ${path.join(".").slice(0, 60)} `;
  throw new Problem(
    `${reader} passes on a value ${place}that JSON cannot hold`,
  );
}

const isScalar = (value: unknown): boolean =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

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
  const deep = path.length >= MOST_LEVELS;
  if (typeof value !== "object" || value === null || deep)
    return unfaithful(reader, path);
  const at = (key: string, item: unknown) =>
    plain(item, reader, [...path, key]);
  if (Array.isArray(value))
    return Array.from(value, (item, i) => at(String(i), item));
  if (!isPlain(value)) return unfaithful(reader, path);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, at(key, item)]),
  );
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
    result = { problem: words(error) };
  }
  await Bun.write(Bun.stdout, `\n${request.mark}${stringify(result)}\n`);
}

/** The text after `mark` on the first line that has it, as soon as that line is whole; `null` when the output ends without one. */
async function marked(
  output: ReadableStream<Uint8Array>,
  mark: string,
): Promise<string | null> {
  const decoder = new TextDecoder();
  let printed = "";
  for await (const bytes of output) {
    printed += decoder.decode(bytes, { stream: true });
    const at = printed.indexOf(`\n${mark}`) + 1;
    const end = at === 0 ? -1 : printed.indexOf("\n", at);
    if (end >= 0) return printed.slice(at + mark.length, end);
  }
  return null;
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
  const said = new Response(child.stderr).text();
  const answer = await marked(child.stdout, mark);
  if (answer !== null) child.kill("SIGKILL");
  const status = await child.exited;
  rmSync(directory, { recursive: true, force: true });
  if (answer === null)
    throw new Problem(
      `a run ended without an answer (status ${status}): ${words(await said)}`,
    );
  const result: RunResult = parse(answer);
  if ("problem" in result) throw new Problem(result.problem);
  return result.run;
}

/** Every run of a setting, one after another: they share one processor, so more at once gain nothing. */
async function resultOf(setting: ProbedSetting): Promise<ProbeResult> {
  const { name, sections } = setting;
  try {
    const made: ProbeRun[] = [];
    for (const section of sections) made.push(await run(setting, section));
    return { name, runs: made };
  } catch (error) {
    return { name, problem: words(error) };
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
