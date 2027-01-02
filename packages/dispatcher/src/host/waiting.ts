// Scope: what waits on this machine, asked by `jig` before another dispatcher
// takes over (packages/README.md § Upgrade). Another release may read these
// files otherwise, so the dispatcher that wrote them answers, and it must go
// out with nothing owed. One state folder can serve several hubs, and no
// configuration is given, so the instances are found by their files.
//
// Every lock is held until standard input closes, so that no dispatcher starts
// between the answer and the switch. What cannot be read counts as waiting.
import { existsSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { type OpenEffect, openEffectsOf } from "../effects/journal.ts";
import { answerRoom } from "../publisher/answer-room.ts";
import {
  openPublications,
  publisherDirectory,
} from "../publisher/publications.ts";
import { holdAlone, StillRunning } from "./process.ts";
import { openSlots } from "./slot.ts";
import { howToStop } from "./stop-words.ts";

/** One thing that waits, in the words a person reads. */
interface Waiting {
  /** The state folder and the name of the dispatcher in it. */
  readonly dispatcher: string;
  readonly kind:
    | "running"
    | "attempt"
    | "effect"
    | "result"
    | "answer"
    | "damaged";
  readonly detail: string;
}

const SCHEMA = "jig-dispatcher-waiting/v1";

/** What an instance leaves in the state folder. Its name is before the ending. */
const ENDINGS = [
  ".lock",
  ".effects.sqlite",
  ".attempts",
  ".attempt.json",
] as const;

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The instances with files in `state`. A count of hand-overs without its journal is one too. */
function instancesIn(state: string): string[] {
  const names = [
    ...namesIn(state).flatMap((name) =>
      ENDINGS.filter((ending) => name.endsWith(ending)).map((ending) =>
        name.slice(0, -ending.length),
      ),
    ),
    ...namesIn(join(state, "guard"))
      .filter((name) => name.endsWith(".handed-over"))
      .map((name) => basename(name, ".handed-over")),
  ];
  return [...new Set(names)].filter((name) => name !== "").sort();
}

type Found = Omit<Waiting, "dispatcher">;

/** What `look` finds, or that it could not look. */
function orDamaged(what: string, look: () => Found[]): Found[] {
  try {
    return look();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [{ kind: "damaged", detail: `${what} cannot be read: ${reason}` }];
  }
}

const effectText = ({ work, attempt, slot, step }: OpenEffect) =>
  `${slot} of attempt ${attempt} at ${work} is ${step}`;

function ofInstance(state: string, instance: string): Found[] {
  const path = join(state, `${instance}.effects.sqlite`);
  const guard = join(state, "guard", `${instance}.handed-over`);
  const slots = openSlots(
    join(state, `${instance}.attempts`),
    join(state, `${instance}.attempt.json`),
  );
  return [
    ...orDamaged("the attempts", () =>
      [...slots.held(), ...slots.cleanup()].flatMap((slot) => {
        const held = slot.read();
        if (!held) return [];
        const { workId } = held.offer;
        return [{ kind: "attempt", detail: `${workId} is ${held.phase}` }];
      }),
    ),
    ...orDamaged("the journal of effects", () =>
      openEffectsOf(path, guard).map((effect) => ({
        kind: "effect",
        detail: effectText(effect),
      })),
    ),
  ];
}

/** Results that wait for an approval, the hub or the forge, and answers of
 * agents that no publication took over. A result that was only kept and has no
 * attempt any more is never published, so it waits for nothing. */
function ofPublisher(state: string): Found[] {
  const root = publisherDirectory(state);
  const damaged: Found[] = [];
  const results = orDamaged("the publications", () =>
    openPublications(root)
      .waiting((detail) => damaged.push({ kind: "damaged", detail }))
      .map(({ prepared, waiting }) => ({
        kind: "result",
        detail: `${prepared.workId} waits for ${waiting?.for ?? "its publication"}`,
      })),
  );
  const answers = join(root, "answers");
  return [
    ...results,
    ...damaged,
    ...orDamaged("the answers", () =>
      namesIn(answers)
        .filter((name) => !name.endsWith(".next"))
        .filter((name) => answerRoom(join(answers, name)).read() !== undefined)
        .map((name) => ({
          kind: "answer",
          detail: `an agent's answer is kept in ${join(answers, name)}`,
        })),
    ),
  ];
}

/** Hold every instance in `states` off and say what waits in them. */
function holdAndList(states: readonly string[]) {
  using locks = new DisposableStack();
  const waiting = states.flatMap((state) => {
    const instances = instancesIn(state);
    const busy: Waiting[] = [];
    for (const instance of instances)
      try {
        locks.use(holdAlone(join(state, `${instance}.lock`)));
      } catch (error) {
        const dispatcher = join(state, instance);
        busy.push(
          error instanceof StillRunning
            ? {
                dispatcher,
                kind: "running",
                detail: `this dispatcher is running: ${howToStop(join(state, `${instance}.lock`))}`,
              }
            : {
                dispatcher,
                kind: "damaged",
                detail: `its lock cannot be taken: ${String(error)}`,
              },
        );
      }
    // A dispatcher that runs changes its files, so they are read only when none does.
    if (busy.length > 0) return busy;
    return [
      ...instances.flatMap((instance) =>
        ofInstance(state, instance).map((found) => ({
          dispatcher: join(state, instance),
          ...found,
        })),
      ),
      ...ofPublisher(state).map((found) => ({ dispatcher: state, ...found })),
    ];
  });
  return { waiting, locks: locks.move() };
}

/** `waiting --state DIR …`: one line of JSON, then the locks are held until
 * standard input closes. */
export async function waiting(args: string[]) {
  const { state: states = [] } = parseArgs({
    args,
    options: { state: { type: "string", multiple: true } },
  }).values;
  if (states.length === 0 || !states.every(isAbsolute)) {
    console.error(
      "invalid-arguments: Name each state folder with --state and its absolute path",
    );
    process.exitCode = 1;
    return;
  }
  const missing = states.find((state) => !existsSync(state));
  if (missing !== undefined) {
    console.error(`not-found: There is no folder ${missing}`);
    process.exitCode = 1;
    return;
  }
  const held = holdAndList(states);
  using _locks = held.locks;
  console.log(JSON.stringify({ schema: SCHEMA, waiting: held.waiting }));
  for await (const _chunk of process.stdin);
}
