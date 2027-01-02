// Scope: asking the installed dispatcher what waits on this machine. Only the
// dispatcher that wrote a journal is known to read it, so the one that is in
// force is asked, never the one of the new release. It answers for each state
// folder a dispatcher registered beside the installation record, and for the
// usual one. While it is held it keeps every dispatcher from starting, so
// nothing new can wait between the answer and the switch. One that it could not
// know of, because it never ran here before, is kept out by the start lock.
//
// Whatever cannot be read counts as waiting: a switch that is refused once too
// often loses nothing.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { harnessDir, type InstalledSet } from "../record.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
  type WaitingWork,
} from "../refusal.ts";
import { listOf, literal, open, parseJson, text, that } from "../shape.ts";
import { within } from "../time.ts";
import { type Caller, readTrusted } from "../trusted-file.ts";
import { holdStarts } from "./lock.ts";
import { folderProblem } from "./stage.ts";

/** How long the dispatcher gets to read its files. */
const ANSWER_MS = 60_000;

/** Where each dispatcher that reads the installation record says where its state is. */
export const registrations = (home: string): string =>
  join(harnessDir(home), "dispatchers");

const REGISTRATION = open({
  schema: literal("jig-dispatcher-registration/v1"),
  state: that(
    (value): value is string => typeof value === "string" && isAbsolute(value),
  ),
});
const ANSWER = open({
  schema: literal("jig-dispatcher-waiting/v1"),
  waiting: listOf(
    open({
      dispatcher: text(/^[^\0]{1,4096}$/),
      kind: text(/^[a-z-]{1,32}$/),
      detail: text(/^[^\0]{0,4096}$/),
    }),
    0,
    100_000,
  ),
});

const unknown = (reason: string): Refusal =>
  refuse(
    "dependency-unavailable",
    `whether work waits in the dispatcher's journal cannot be told: ${reason}`,
  );

/** The state folders a dispatcher of this machine may have. */
function stateFolders(home: string, caller: Caller): Outcome<string[]> {
  const folder = registrations(home);
  const usual = [
    join(home, "dispatcher"),
    join(homedir(), ".jig", "dispatcher"),
  ];
  const found = new Set(usual.filter((each) => existsSync(each)));
  if (!existsSync(folder)) return ok([...found]);
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".json")) continue;
    const file = join(folder, name);
    const bytes = readTrusted(file, `the registration ${file}`, caller);
    if (!bytes.ok) return unknown(bytes.reason);
    const read = parseJson(
      bytes.value.toString("utf8"),
      REGISTRATION,
      "registration",
    );
    if (!read.ok) return unknown(`${file} is not valid at ${read.at}`);
    if (!existsSync(read.value.state))
      return unknown(
        `the folder ${read.value.state} that ${file} names is not there; if that dispatcher is gone for good, remove ${file}`,
      );
    found.add(read.value.state);
  }
  return ok([...found]);
}

/** No dispatcher starts while this is held. */
export interface Held {
  readonly release: () => Promise<void>;
}
const NOTHING_HELD: Held = { release: () => Promise.resolve() };

/** Ends the dispatcher that holds the locks. */
function releasing(child: ReturnType<typeof spawn>, ended: Promise<unknown>) {
  return async () => {
    child.stdin?.end();
    if ((await within(5_000, ended, "late")) === "late") {
      child.kill("SIGKILL");
      await ended;
    }
  };
}

/** Refuses when anything waits in a journal of this machine; otherwise holds off every dispatcher until it is released. */
export async function holdWhenNothingWaits(
  home: string,
  installed: InstalledSet,
  caller: Caller,
): Promise<Outcome<Held>> {
  // First, so that every dispatcher either is found below or has yet to start.
  const starts = await holdStarts(harnessDir(home));
  if (!starts.ok) return starts;
  const letStart = () => starts.value[Symbol.dispose]();
  try {
    const held = await holdKnown(home, installed, caller);
    if (!held.ok) {
      letStart();
      return held;
    }
    const release = () => held.value.release().finally(letStart);
    return ok({ release });
  } catch (error) {
    letStart();
    throw error;
  }
}

/** The same for the dispatchers that ran here before. */
async function holdKnown(
  home: string,
  installed: InstalledSet,
  caller: Caller,
): Promise<Outcome<Held>> {
  const folders = stateFolders(home, caller);
  if (!folders.ok) return folders;
  if (folders.value.length === 0) return ok(NOTHING_HELD);
  const problem = folderProblem(installed, "dispatcher", caller);
  if (problem !== undefined)
    return unknown(
      `${problem.reason}. Make it whole with \`jig upgrade --release <the folder of release ${installed.sequence}>\`, then run this again. Without that folder, and only when its work may be lost, move ${folders.value.join(" and ")} aside`,
    );
  const child = spawn(
    process.execPath,
    [
      "--no-install",
      "--no-env-file",
      "--config=/dev/null",
      join(installed.dispatcher.path, "main.js"),
      "waiting",
      ...folders.value.flatMap((state) => ["--state", state]),
    ],
    {
      cwd: "/",
      // A compiled program is Bun itself when it is asked to be.
      env: {
        BUN_BE_BUN: "1",
        HOME: homedir(),
        PATH: "/usr/bin:/bin",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const ended = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(errorName(error)));
    child.once("close", (code) => resolve(`exit ${code}`));
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (said: string) => {
    errors = `${errors}${said}`.slice(-400);
  });
  child.stdin.on("error", () => undefined);
  const line = new Promise<string>((resolve) => {
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (said: string) => {
      text += said;
      if (said.includes("\n")) resolve(text.slice(0, text.indexOf("\n")));
    });
  });
  const said = await within(
    ANSWER_MS,
    Promise.race([line, ended.then((why) => ({ why }))]),
    { why: "it did not answer in time" },
  );
  const release = releasing(child, ended);
  if (typeof said !== "string") {
    await release();
    return unknown(
      `the installed dispatcher gave no answer (${said.why}) ${errors.trim()}`,
    );
  }
  const answer = parseJson(said, ANSWER, "answer");
  if (answer.ok && answer.value.waiting.length === 0) return ok({ release });
  await release();
  return answer.ok
    ? waits(answer.value.waiting)
    : unknown(`the installed dispatcher's answer is not valid at ${answer.at}`);
}

/** The refusal that lists what waits. */
function waits(waiting: readonly WaitingWork[]): Refusal {
  return {
    ...refuse(
      "dependency-unavailable",
      waiting.some(({ kind }) => kind === "running")
        ? `the release brings another dispatcher, and ${waiting
            .filter(({ kind }) => kind === "running")
            .map(({ dispatcher, detail }) => `${dispatcher}: ${detail}`)
            .join("; ")}. Stop it when its work has ended, then run this again`
        : "the release brings another dispatcher, and work waits in the journal of the installed one: let it go out first, then run this again",
    ),
    waiting,
  };
}
