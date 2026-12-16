/**
 * The program that observes how the code of one past revision treats a
 * setting. It runs only inside the confined runner, staged beside that code
 * as `probe/main.ts`, with the code itself under `repo/` at its own paths.
 *
 * It is told which function reads the setting's section, what that section
 * holds in each run and, where the host has one, which adapter shows what a
 * consumer does with the result. It prints one answer and judges nothing. A
 * setting that cannot be observed has a problem in words instead of runs, so
 * one broken module takes nothing from the others. Whatever it prints went
 * through historical code, so the host reads the answer as untrusted data.
 */
import { mkdirSync } from "node:fs";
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

/** A value as JSON holds it. */
const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value) ?? "null");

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
type Behave = (settings: unknown) => Promise<string | null>;

const notAsked: Behave = () => Promise.resolve(null);

let directories = 0;
function newDirectory(): string {
  directories += 1;
  const path = join(SCRATCH, `run-${directories}`);
  mkdirSync(path);
  return path;
}

async function askedOf({
  file,
  name,
  adapter,
}: NonNullable<ProbedSetting["consumer"]>): Promise<Behave> {
  const used = await exported(join("repo", file), name);
  const observe = (await exported(adapter, "observe")) as Observe;
  return async (settings) =>
    words(
      await during(`${name} threw`, () =>
        observe(used, settings, newDirectory()),
      ),
    );
}

/** One run: the section as it is read, and what comes of it. */
async function runOf(read: () => unknown, behave: Behave): Promise<ProbeRun> {
  const answer = answered(await read());
  if ("refusal" in answer)
    return { accepted: false, ...answer, effective: null, behavior: null };
  const { passed } = answer;
  return {
    accepted: true,
    refusal: null,
    effective: plain(passed),
    behavior: await behave(passed),
  };
}

async function runsOf(setting: ProbedSetting): Promise<ProbeRun[]> {
  const { file, name } = setting.read;
  const reader = await exported(join("repo", file), name);
  const { consumer } = setting;
  const behave = consumer === null ? notAsked : await askedOf(consumer);
  const runs: ProbeRun[] = [];
  for (const section of setting.sections) {
    const read = () =>
      during(`${name} threw`, () => reader(section ?? undefined));
    runs.push(await runOf(read, behave));
  }
  return runs;
}

async function resultOf(setting: ProbedSetting): Promise<ProbeResult> {
  const { name } = setting;
  try {
    return { name, runs: await runsOf(setting) };
  } catch (error) {
    return { name, problem: words(error) };
  }
}

/** The caller is the reader in settings-behavior.ts and no one else, so a request that has settings is whole. */
const isRequest = (value: unknown): value is ProbeRequest =>
  typeof value === "object" && value !== null && "settings" in value;

async function main(): Promise<void> {
  const request: unknown = JSON.parse(await Bun.stdin.text());
  if (!isRequest(request)) throw new Problem("the request names no setting");
  const settings: ProbeResult[] = [];
  for (const setting of request.settings)
    settings.push(await resultOf(setting));
  const answer: ProbeAnswer = { version: 1, settings };
  await Bun.write(Bun.stdout, JSON.stringify(answer));
}

if (import.meta.main) await main();
