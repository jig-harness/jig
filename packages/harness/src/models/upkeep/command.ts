// Scope: the host's read-only daily check and its opt-in scheduler entry.
import { parseArgs } from "node:util";
import { MANAGED_MARK } from "../../agent-env.ts";
import {
  EXIT,
  exitCodeOf,
  guidance,
  type Refusal,
  refuse,
} from "../../refusal.ts";
import { type ModelReference, modelKey } from "./check.ts";
import { type ModelUpkeepRun, runModelUpkeep } from "./run.ts";
import { manageModelTimer } from "./timer.ts";

const USAGE = [
  "usage: jig model-check [--runner-settings FILE] [--json]",
  "       jig model-check install-timer [--runner-settings FILE] [--yes]",
  "       jig model-check uninstall-timer [--yes]",
].join("\n");

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

const modelLabel = ({ maker, supplier, model }: ModelReference): string =>
  `${maker} ${model} (${supplier})`;

interface Options {
  readonly help: boolean;
  readonly json: boolean;
  readonly runnersFile: string | undefined;
  readonly yes: boolean;
}

function readOptions(
  args: readonly string[],
  check: boolean,
  remove: boolean,
): Options {
  const { values } = parseArgs({
    args: check ? [...args] : args.slice(1),
    options: {
      help: { type: "boolean" },
      ...(remove ? {} : { "runner-settings": { type: "string" } }),
      ...(check ? { json: { type: "boolean" } } : { yes: { type: "boolean" } }),
    },
  });
  const runners = values["runner-settings"];
  return {
    help: values.help === true,
    json: "json" in values && values.json === true,
    runnersFile: typeof runners === "string" ? runners : undefined,
    yes: "yes" in values && values.yes === true,
  };
}

function printCheck(
  { reused, result, newWarnings: warnings }: ModelUpkeepRun,
  json: boolean,
): void {
  if (json) {
    console.log(
      JSON.stringify({ ...result, newWarnings: warnings, reused }, null, 2),
    );
    return;
  }
  console.log(
    `Model check ${result.day} UTC${reused ? " (already recorded)" : ""}`,
  );
  for (const warning of warnings)
    console.log(
      `WARNING ${modelLabel(warning)} retires ${warning.retiresOn} according to ${warning.source} (read ${warning.observedOn})`,
    );
  const justWarned = new Set(warnings.map(modelKey));
  for (const warning of result.warned.filter(
    (entry) => !justWarned.has(modelKey(entry)),
  )) {
    console.log(
      `Retirement warning on record for ${modelLabel(warning)}: ${warning.retiresOn} according to ${warning.source} (read ${warning.observedOn})`,
    );
  }
  for (const notice of result.conflictingNotices)
    console.log(
      `Conflicting retirement evidence for ${modelLabel(notice)}: ${notice.retiresOn} at ${notice.source}`,
    );
  for (const { status, source, failure, observedOn } of result.coverage) {
    const details = [observedOn && `read ${observedOn}`, failure]
      .filter(Boolean)
      .join(", ");
    console.log(`${status} ${source}${details ? ` (${details})` : ""}`);
  }
  if (result.lifecycleMissing.length > 0)
    console.log(
      `Missing lifecycle coverage: ${result.lifecycleMissing.join(", ")}`,
    );
  for (const item of result.missing)
    console.log(`Missing current evidence for ${modelLabel(item)}`);
  if (!reused)
    for (const change of result.changes)
      console.log(`${change.kind} ${modelLabel(change)} at ${change.source}`);
}

export async function modelUpkeepCommand(
  args: readonly string[],
  home: string,
): Promise<number> {
  const remove = args[0] === "uninstall-timer";
  const check = args[0] !== "install-timer" && !remove;
  let values: Options;
  try {
    values = readOptions(args, check, remove);
  } catch {
    return refused(refuse("invalid-request", USAGE));
  }
  if (values.help) {
    console.log(USAGE);
    return EXIT.done;
  }
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse(
        "effect-forbidden",
        "a managed worker does not run or install model upkeep",
      ),
    );

  const { runnersFile } = values;
  if (check) {
    const ran = await runModelUpkeep({ home, runnersFile });
    if (!ran.ok) return refused(ran);
    printCheck(ran.value, values.json);
  } else {
    const timer = await manageModelTimer(home, runnersFile, remove, values.yes);
    if (!timer.ok) return refused(timer);
    console.log(timer.value);
  }
  return EXIT.done;
}
