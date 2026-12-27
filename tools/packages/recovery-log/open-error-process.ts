// Opens a used recovery log and its copy while one step of the opening fails,
// each step in turn. Then it closes what stayed open, as the end of a process
// does, opens both again and appends. It prints what went wrong.
import * as sqlite from "bun:sqlite";
import { mock } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Whether the copy misses the log's last entry when both are opened. */
export type Copy = "equal" | "behind";
export interface Outcome {
  readonly steps: readonly string[];
  readonly problems: readonly string[];
}

let failing = 0;
let steps: string[] | undefined;
let injected: Error | undefined;
/** The file that the failing step was about, while each is opened by itself. */
let about: string | undefined;

function step(name: string, file?: unknown) {
  if (!steps) return;
  steps.push(name);
  if (steps.length !== failing) return;
  // A step on their directory is about neither.
  if (!steps.includes("BEGIN") && `${file}`.includes(".sqlite"))
    about = `${file}`;
  injected = Object.assign(new Error(`EMFILE: ${name}`), { code: "EMFILE" });
  throw injected;
}

// Before the Hub's modules bind these names. An import of `node:fs` would bind
// them here.
const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
const { copyFileSync, mkdirSync } = fs;
for (const [name, call] of Object.entries(fs)) {
  // A close gives back what it holds also when it fails.
  if (!name.endsWith("Sync") || /^(close|exists)Sync$/.test(name)) continue;
  const real = call as (...args: unknown[]) => unknown;
  const stepped = (...args: unknown[]) => {
    step(name, args[0]);
    return real(...args);
  };
  Object.assign(fs, { [name]: Object.assign(stepped, real) });
}

const open = new Set<sqlite.Database>();
class SteppedDatabase extends sqlite.Database {
  constructor(...args: ConstructorParameters<typeof sqlite.Database>) {
    step("new Database", args[0]);
    super(...args);
    open.add(this);
  }
  override run(...args: Parameters<sqlite.Database["run"]>) {
    // The end of a refused transaction, not a step of the opening.
    if (args[0] !== "ROLLBACK") step(args[0], this.filename);
    return super.run(...args);
  }
  override query(...args: Parameters<sqlite.Database["query"]>) {
    step(args[0], this.filename);
    return super.query(...args) as never;
  }
  override close(throwOnError?: boolean) {
    super.close(throwOnError);
    open.delete(this);
  }
}
const real = { ...sqlite };
mock.module("bun:sqlite", () => ({
  ...real,
  Database: SteppedDatabase,
  default: SteppedDatabase,
}));

const {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
  RecoveryLogFault,
} = await import("../../../packages/hub/src/recovery-log/sqlite.ts");
const { FixtureRequestError } = await import("./fixture.ts");
const { entry, readHead } = await import("./sqlite-process.ts");

async function append(path: string, copyPath?: string) {
  using log = openSqliteRecoveryLog(path, copyPath ? { copyPath } : {});
  const next = entry(crypto.randomUUID(), await readHead(log));
  const added = await log.append(next);
  if (!added.ok) throw new FixtureRequestError(added.code);
  return added.value.seq;
}

const codeOf = (error: unknown) =>
  error instanceof RecoveryLogFault ? error.code : `${error}`;

/** Why the opening of both files is refused, if it is. */
function refusalOf(path: string, copyPath: string): unknown {
  try {
    openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Whether the fault names the log or the copy that this file belongs to. */
const namesFile = (fault: unknown, file: string) =>
  fault instanceof RecoveryLogFault && file.includes(fault.path);

/** Open both files with step `at` failing, and close what stays open. Gives the
 * steps that were taken, and what is wrong. */
function openFailing(at: number, path: string, copyPath: string) {
  failing = at;
  injected = undefined;
  about = undefined;
  const taken: string[] = [];
  steps = taken;
  const refusal = refusalOf(path, copyPath);
  steps = undefined;
  const reported =
    refusal instanceof RecoveryLogFault ? refusal.cause : refusal;
  const wrong: string[] = [];
  if (reported !== injected || (injected && reported === refusal))
    wrong.push(`${refusal} for ${injected}`);
  if (about && !namesFile(refusal, about))
    wrong.push(`${refusal} for a step on ${about}`);
  if (open.size > 0) wrong.push(`${open.size} connections stay open`);
  for (const left of [...open]) left.close();
  return { taken, wrong };
}

let path = "";
let copyPath = "";
let entries = 0;
const problems: string[] = [];

async function make(root: string) {
  const directory = join(root, crypto.randomUUID());
  mkdirSync(directory, { mode: 0o700 });
  path = join(directory, "log.sqlite");
  copyPath = join(directory, "copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
  // The second entry stands in the write-ahead log only.
  await append(path, copyPath);
  entries = await append(path, copyPath);
}

/** Open both with step `at` failing, and then append as the next start does. */
async function openAndAppend(copy: Copy, at: number, root: string) {
  if (copy === "behind") entries = await append(path);
  const { taken, wrong } = openFailing(at, path, copyPath);
  const found = await append(path, copyPath).catch(codeOf);
  entries += 1;
  if (found !== entries) wrong.push(`then ${found}, not entry ${entries}`);
  if (wrong.length > 0) {
    problems.push(`${at} ${taken.at(-1)}: ${wrong.join(", ")}`);
    await make(root);
  }
  return taken;
}

/** A failed opening makes no other file the log. */
async function replaceAfterFailure(
  file: "log" | "copy",
  at: number,
  root: string,
) {
  await make(root);
  const older = join(root, `older-${file}`);
  const replaced = file === "log" ? path : copyPath;
  copyFileSync(replaced, older);
  await append(path, copyPath);
  openFailing(at, path, copyPath);
  copyFileSync(older, replaced);
  const found = await append(path, copyPath).catch(codeOf);
  if (found !== "log-replaced") problems.push(`older ${file}: ${found}`);
}

async function sweep(copy: Copy, root: string): Promise<Outcome> {
  await make(root);
  const all = await openAndAppend(copy, 0, root);
  for (let at = 1; at <= all.length; at += 1)
    await openAndAppend(copy, at, root);
  await replaceAfterFailure("log", all.length, root);
  await replaceAfterFailure("copy", all.length, root);
  return { steps: all, problems };
}

if (import.meta.main) {
  const [copy, root = ""] = process.argv.slice(2);
  console.log(JSON.stringify(await sweep(copy as Copy, root)));
}
