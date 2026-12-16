/**
 * The store's command:
 *
 *   bun tools/procedures/store/cli.ts record --repository <name> --file <json>
 *   bun tools/procedures/store/cli.ts report --repository <name> [--as-of <instant>]
 *   bun tools/procedures/store/cli.ts expire --repository <name> --retention-days <n> [--as-of <instant>]
 *
 * Exit 0 when done, 1 when the store refused (the code is on stderr), 2 for
 * a usage error. `record` takes one versioned record from a file.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../../plugin/shared/cli.ts";
import { attempt } from "../../../plugin/shared/outcome.ts";
import { currentMs, parseMs } from "../../../plugin/shared/time.ts";
import { MAX_RETENTION_DAYS } from "./expiry.ts";
import { normalizeRepository } from "./identity.ts";
import { parseRecord } from "./records.ts";
import { openStore, type Store } from "./store.ts";

const USAGE =
  "usage: cli.ts record|report|expire --repository <name> [--as-of <instant>] [--file <json>] [--retention-days <n>]";

function instantOf(text: string | undefined): number {
  if (text === undefined) return currentMs();
  const ms = parseMs(text);
  if (!Number.isFinite(ms))
    throw new ExitError(
      USAGE_EXIT,
      `--as-of is not an instant: ${text}\n${USAGE}`,
    );
  return ms;
}

function refuse(code: string, reason: string): number {
  console.error(JSON.stringify({ ok: false, code, reason }));
  return 1;
}

function readRecord(file: string | undefined): unknown {
  if (file === undefined)
    throw new ExitError(USAGE_EXIT, `record needs --file\n${USAGE}`);
  const raw = attempt("unreadable", `${file} is not a readable JSON file`, () =>
    JSON.parse(readFileSync(file, "utf8")),
  );
  if (!raw.ok)
    throw new ExitError(USAGE_EXIT, raw.failure.reason, {
      cause: raw.failure.cause,
    });
  return raw.value;
}

/** Whether the record can be a store's first: a study that names its repository. */
function startsStore(raw: unknown, repository: string): boolean {
  const parsed = parseRecord(raw);
  return (
    parsed.ok &&
    parsed.value.type === "study" &&
    normalizeRepository(parsed.value.repository) ===
      normalizeRepository(repository)
  );
}

function record(store: Store, raw: unknown): number {
  const result = store.record(raw);
  if (!result.ok) return refuse(result.failure.code, result.failure.reason);
  console.log(JSON.stringify({ ok: true, ...result.value }));
  return 0;
}

function run(argv: string[], env: Record<string, string | undefined>): number {
  const [command, ...rest] = argv;
  if (command !== "record" && command !== "report" && command !== "expire")
    throw new ExitError(
      USAGE_EXIT,
      `unknown command ${command ?? "(none)"}\n${USAGE}`,
    );
  const { values } = strictOptions(
    {
      args: rest,
      options: {
        repository: { type: "string" },
        "as-of": { type: "string" },
        file: { type: "string" },
        "retention-days": { type: "string" },
      },
    },
    USAGE,
  );
  if (values.repository === undefined)
    throw new ExitError(USAGE_EXIT, `--repository is required\n${USAGE}`);
  const asOfMs = instantOf(values["as-of"]);
  const retention = values["retention-days"] ?? "";
  const days = /^\d+$/.test(retention) ? Number(retention) : Number.NaN;
  if (command === "expire" && !(days <= MAX_RETENTION_DAYS))
    throw new ExitError(
      USAGE_EXIT,
      `expire needs --retention-days, a whole number up to ${MAX_RETENTION_DAYS}\n${USAGE}`,
    );
  const raw = command === "record" ? readRecord(values.file) : undefined;
  // Only a study may start a store: a mistyped name must not look like one
  // with nothing in it to report or expire.
  const opened = openStore(values.repository, env, {
    existing: !startsStore(raw, values.repository),
  });
  if (!opened.ok) return refuse(opened.failure.code, opened.failure.reason);
  const store = opened.value;
  try {
    if (command === "record") return record(store, raw);
    const done =
      command === "report" ? store.report(asOfMs) : store.expire(asOfMs, days);
    if (!done.ok) return refuse(done.failure.code, done.failure.reason);
    console.log(
      JSON.stringify(
        "model" in done.value
          ? {
              ok: true,
              revision: done.value.model.storeRevision,
              asOf: done.value.model.asOf,
              ...done.value.paths,
            }
          : { ok: true, directory: store.directory, ...done.value },
      ),
    );
    return 0;
  } finally {
    store.close();
  }
}

if (import.meta.main) cli(() => run(process.argv.slice(2), process.env));
