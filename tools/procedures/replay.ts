/**
 * The study command. It replays the pilot's procedures over past changes,
 * the check and then the judge, as docs/procedure-pilot.md says:
 *
 *   bun tools/procedures/replay.ts prepare --study <private study.yaml>
 *   bun tools/procedures/replay.ts run     --study-id <id>
 *   bun tools/procedures/replay.ts verify  --study-id <id>
 *   bun tools/procedures/replay.ts grade   --study-id <id> --verdicts <grades.json>
 *   bun tools/procedures/replay.ts report  --study-id <id>
 *   bun tools/procedures/replay.ts recheck --study-id <id> --case <case> --corrected <commit> [--intervention <key>]
 *   bun tools/procedures/replay.ts erase   --study-id <id>
 *
 * Only `run` asks a model anything. Exit 0 when done, 1 when refused, with
 * `{ok: false, code, reason}` on stderr, 2 for a usage error. What a blocked
 * `prepare`, a stopped `run`, a `verify` that found a difference and a
 * `recheck` that found no correction have to say is on stdout all the same.
 * How to run a study: study/README.md.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { failureFields } from "../../plugin/shared/errors.ts";
import { log, logEnabled } from "../../plugin/shared/log.ts";
import {
  attempt,
  type Failure,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { gradeStudy, reportStudy } from "./study/conclude.ts";
import { eraseStudy, runStudy, verifyStudy } from "./study/execute.ts";
import { type StudyHost, withThisHost } from "./study/host.ts";
import { notesOn, readyStudy, selectStudy } from "./study/prepare.ts";
import { recheckCase, type Rechecked } from "./study/recheck.ts";
import { openStudy, type SealedStudy, sealStudy } from "./study/seal.ts";
import { readStudy } from "./study/study-file.ts";

const USAGE = `usage: replay.ts prepare --study <study.yaml>
       replay.ts run|verify|report|erase --study-id <id>
       replay.ts grade --study-id <id> --verdicts <grades.json>
       replay.ts recheck --study-id <id> --case <case> --corrected <commit> [--intervention <key>]`;

type Flags = Record<string, string | undefined>;

function refuse({
  code,
  reason,
  cause,
}: Pick<Failure, "code" | "reason" | "cause">): number {
  if (cause !== undefined && logEnabled("debug"))
    log.debug("cause", failureFields(cause));
  console.error(JSON.stringify({ ok: false, code, reason }));
  return 1;
}

function say(value: object): void {
  console.log(JSON.stringify(value, null, 2));
}

/** The value of a flag the command cannot do without. */
function needed(flags: Flags, name: string): string {
  const value = flags[name];
  if (value === undefined || value === "")
    throw new ExitError(USAGE_EXIT, `--${name} is required\n${USAGE}`);
  return value;
}

function readJson(path: string): unknown {
  const read = attempt(
    "unreadable",
    `${path} is not a readable JSON file`,
    (): unknown => JSON.parse(readFileSync(path, "utf8")),
  );
  if (!read.ok)
    throw new ExitError(USAGE_EXIT, read.failure.reason, {
      cause: read.failure.cause,
    });
  return read.value;
}

async function prepare(flags: Flags, host: StudyHost): Promise<number> {
  const study = readStudy(needed(flags, "study"));
  if (!study.ok) return refuse(study.failure);
  const selected = await selectStudy(study.value);
  if (!selected.ok) return refuse(selected.failure);
  const made = await readyStudy(selected.value, host);
  if (!made.ok) return refuse(made.failure);
  const { ready, blockers } = made.value;
  const about = {
    procedures: selected.value.selections,
    notes: notesOn(selected.value, ready?.runs),
    blockers,
  };
  if (ready === null) {
    say({ ok: false, study: null, ...about });
    const kinds = [...new Set(blockers.map(({ kind }) => kind))].join(", ");
    return refuse({
      code: "blocked",
      reason: `nothing was sealed, for want of ${kinds}`,
    });
  }
  const sealed = sealStudy(study.value, ready, host.env, host.now());
  if (!sealed.ok) return refuse(sealed.failure);
  const costs = ready.runs.map(({ input, maximumMicros }) => ({
    instance: input.instance.id,
    maximum_micros: maximumMicros,
  }));
  say({ ok: true, ...sealed.value, costs, ...about });
  return 0;
}

/** Say what `outcome` came to; it is done unless `unfinished` finds something in it. */
function conclude<T extends object>(
  outcome: Outcome<T>,
  unfinished: (value: T) => Pick<Failure, "code" | "reason"> | null = () =>
    null,
): number {
  if (!outcome.ok) return refuse(outcome.failure);
  const left = unfinished(outcome.value);
  say({ ok: left === null, ...outcome.value });
  return left === null ? 0 : refuse(left);
}

/**
 * Aborts when somebody stops this process, so what is in flight ends and is
 * recorded. The listeners stay: without one of its own, the process would end
 * as soon as its temporary files are removed.
 */
function stopSignal(): AbortSignal {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const)
    process.on(name, () => stop.abort());
  return stop.signal;
}

/** What keeps a recheck from saying that the correction holds; `null` when it does. */
function uncorrected({
  coverage,
  gap,
  settings,
}: Rechecked): Pick<Failure, "code" | "reason"> | null {
  if (coverage !== "complete")
    return {
      code: "no-evidence",
      reason: `its coverage is ${coverage}: ${gap}`,
    };
  const open = settings.flatMap(({ setting, probes }) =>
    probes
      .filter(({ result }) => result !== "pass")
      .map(({ probe, result }) => `${setting}, ${probe}: ${result}`),
  );
  return open.length === 0
    ? null
    : { code: "not-corrected", reason: open.join("; ") };
}

type Step = (
  study: SealedStudy,
  host: StudyHost,
  flags: Flags,
) => Promise<number> | number;

const STEPS: Readonly<Record<string, Step>> = {
  run: async (study, host) =>
    conclude(await runStudy(study, host, stopSignal()), ({ procedures }) => {
      const open = procedures.filter(({ ended }) => !ended);
      return open.length === 0
        ? null
        : {
            code: "stopped",
            reason: `the run ended before every case was done: ${open.map(({ instance }) => instance).join(", ")}`,
          };
    }),
  verify: async (study, host) =>
    conclude(await verifyStudy(study, host, stopSignal()), ({ different }) =>
      different.length === 0
        ? null
        : {
            code: "different",
            reason: `${different.length} results are not what was frozen`,
          },
    ),
  grade: (study, host, flags) =>
    conclude(gradeStudy(study, readJson(needed(flags, "verdicts")), host)),
  erase: (study, host) => {
    const erased = eraseStudy(study, host);
    if (!erased.ok) return refuse(erased.failure);
    say({ ok: true, study: study.sealed.id, ...erased.value });
    return 0;
  },
  report(study, host) {
    const written = reportStudy(study, host);
    if (!written.ok) return refuse(written.failure);
    const { model, paths } = written.value;
    const verdicts = model.procedures.map(({ instance, decision }) => ({
      instance,
      ...decision,
    }));
    say({ ok: true, study: model.study, ...paths, verdicts });
    return 0;
  },
  recheck: async (study, host, flags) =>
    conclude(
      await recheckCase(study, host, {
        case: needed(flags, "case"),
        corrected: needed(flags, "corrected"),
        intervention: flags.intervention,
      }),
      uncorrected,
    ),
};

async function run(argv: string[], host: StudyHost): Promise<number> {
  const [command = "(none)", ...args] = argv;
  const step = STEPS[command];
  if (step === undefined && command !== "prepare")
    throw new ExitError(USAGE_EXIT, `unknown command ${command}\n${USAGE}`);
  const options = {
    study: { type: "string" },
    "study-id": { type: "string" },
    verdicts: { type: "string" },
    case: { type: "string" },
    corrected: { type: "string" },
    intervention: { type: "string" },
  } as const;
  const { values } = strictOptions({ args, options }, USAGE);
  if (step === undefined) return prepare(values, host);
  const opened = openStudy(needed(values, "study-id"), host.env, host.now());
  if (!opened.ok) return refuse(opened.failure);
  try {
    return await step(opened.value, host, values);
  } finally {
    opened.value.store.close();
  }
}

if (import.meta.main)
  cli(() =>
    withThisHost(process.env, (host) => run(process.argv.slice(2), host)),
  );
