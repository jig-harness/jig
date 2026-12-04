#!/usr/bin/env bun
/**
 * `/jig:capacity`'s entry: collect this host's `capacity-snapshot/v1`
 * report with the same collector `jig dispatch capacity` runs (or read one
 * saved from `jig dispatch capacity --json`), read the plan catalog, and
 * write the offline scenario simulator page.
 *
 *   bun capacity.ts [--days N] [--ai-review-db PATH]... [--snapshot FILE]
 *                   [--catalog FILE] [--currency CUR] [--out FILE]
 *
 * It reads only this machine, changes nothing outside the page it writes,
 * and sends nothing. Exit 0 with the page's path on standard output, 1 when
 * the report or the catalog could not be read (the message says why), 2 on
 * a command line it cannot act on.
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { validateSnapshot } from "../../../shared/capacity/validate.ts";
import { jigHome } from "../../../shared/config-layers.ts";
import { consumerRoot } from "../../../shared/consumer.ts";
import { collectCapacity } from "../../../dispatch/lib/capacity-collect.ts";
import { capacityLines } from "../../../dispatch/lib/capacity-lines.ts";
import { unreadPrinter } from "../../../dispatch/lib/capacity-unread.ts";
import { loadCatalog } from "./lib/catalog.ts";
import { renderSimulator } from "./lib/render.ts";

const USAGE = `capacity: write the dispatch capacity simulator page.

Usage:
  bun capacity.ts [--days N] [--ai-review-db PATH]... [--snapshot FILE]
                  [--catalog FILE] [--currency CUR] [--out FILE]

  --days N            Days the report covers, ending now (default 14)
  --ai-review-db PATH A review-usage export to join; repeat for more
  --snapshot FILE     Render a saved capacity-snapshot/v1 report instead
  --catalog FILE      The machine's catalog file
                      (default: ~/.jig/capacity-plans.yaml, when it exists)
  --currency CUR      The budget's currency (default USD)
  --out FILE          The page (default: .context/capacity/capacity.html);
                      the report it was made from is written beside it,
                      as snapshot.json

It prints the report's summary, then the page's path on its last line.`;

/** The machine's own catalog file, beside its other Jig files. */
function machineCatalogPath(): string {
  return join(jigHome(), "capacity-plans.yaml");
}

interface Options {
  days: number;
  reviewDatabases: string[];
  snapshot: string | null;
  catalog: string;
  /** Whether the catalog was named on the command line, so it must exist. */
  catalogNamed: boolean;
  currency: string;
  out: string;
}

type Values = Record<string, string | string[] | boolean | undefined>;

/** The parsed flags, or the usage error's message. */
function flags(argv: readonly string[]): Values | string {
  try {
    return parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        days: { type: "string" },
        "ai-review-db": { type: "string", multiple: true },
        snapshot: { type: "string" },
        catalog: { type: "string" },
        currency: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values as Values;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** `value` resolved as a path, else `fallback`. */
function pathOr<T>(value: Values[string], fallback: T): string | T {
  return typeof value === "string" ? resolve(value) : fallback;
}

/** Why the days or currency given cannot be used; `null` when they can. */
function refusal(days: string, currency: string): string | null {
  if (!/^[0-9]{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 366)
    return `--days needs a whole number from 1 to 366, not ${days}`;
  return /^[A-Z]{3}$/.test(currency)
    ? null
    : `--currency needs a three-letter code such as USD, not ${currency}`;
}

/** The options, or the usage error's message (the usage itself for `--help`). */
function parseOptions(argv: readonly string[]): Options | string {
  const v = flags(argv);
  if (typeof v === "string") return v;
  if (v.help === true) return USAGE;
  const days = String(v.days ?? "14");
  const currency = String(v.currency ?? "USD");
  const refused = refusal(days, currency);
  if (refused !== null) return refused;
  const databases = (v["ai-review-db"] as string[] | undefined) ?? [];
  return {
    days: Number(days),
    reviewDatabases: databases.map((p) => resolve(p)),
    snapshot: pathOr(v.snapshot, null),
    catalog: pathOr(v.catalog, machineCatalogPath()),
    catalogNamed: typeof v.catalog === "string",
    currency,
    out: pathOr(
      v.out,
      join(consumerRoot(), ".context", "capacity", "capacity.html"),
    ),
  };
}

function readSnapshot(options: Options) {
  if (options.snapshot === null) {
    const printer = unreadPrinter((line) => console.error(line));
    const read = collectCapacity({
      days: options.days,
      reviewDatabases: options.reviewDatabases,
      onUnread: printer.onUnread,
    });
    printer.finish();
    return read;
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(options.snapshot, "utf8"));
  } catch (error) {
    return {
      ok: false as const,
      failure: {
        reason: `${options.snapshot} does not read as JSON: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  const valid = validateSnapshot(value);
  return valid.ok
    ? valid
    : {
        ok: false as const,
        failure: { reason: `${options.snapshot}: ${valid.failure.reason}` },
      };
}

/** Whether the two paths name one file, by name or on disk. */
function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  const [x, y] = [a, b].map((p) => statSync(p, { throwIfNoEntry: false }));
  return x !== undefined && x.ino === y?.ino && x.dev === y.dev;
}

/** The files to write: the page, and the report beside it when it was collected here. */
function destinations(
  options: Options,
): { page: string; saved: string | null } | string {
  const saved =
    options.snapshot === null
      ? join(dirname(options.out), "snapshot.json")
      : null;
  if (saved !== null && sameFile(options.out, saved))
    return `--out cannot be ${saved}, where the report is written`;
  if (options.snapshot !== null && sameFile(options.out, options.snapshot))
    return `--out cannot be the report --snapshot reads`;
  for (const path of [options.out, saved])
    if (
      path !== null &&
      statSync(path, { throwIfNoEntry: false })?.isDirectory()
    )
      return `${path} is a directory, not a file to write`;
  return { page: options.out, saved };
}

/**
 * Write each file readable by its owner only, replacing what is there: all
 * are written aside first, then moved into place. The files name accounts
 * and what they used.
 */
function writePrivate(files: readonly [string, string][]): void {
  const aside = files.map(([path]) => `${path}.${process.pid}.tmp`);
  try {
    files.forEach(([, content], i) => {
      writeFileSync(aside[i] as string, content, { mode: 0o600, flag: "wx" });
    });
    files.forEach(([path], i) => {
      renameSync(aside[i] as string, path);
    });
  } finally {
    for (const path of aside) rmSync(path, { force: true });
  }
}

/** Write the page; the exit code. */
export function main(argv: readonly string[]): number {
  const options = parseOptions(argv);
  if (typeof options === "string") {
    const help = options === USAGE;
    (help ? console.log : console.error)(options);
    return help ? 0 : 2;
  }
  const to = destinations(options);
  if (typeof to === "string") {
    console.error(to);
    return 2;
  }
  const snapshot = readSnapshot(options);
  if (!snapshot.ok) {
    console.error(`capacity: ${snapshot.failure.reason}`);
    return 1;
  }
  const catalog = loadCatalog(options.catalog, {
    required: options.catalogNamed,
  });
  if (!catalog.ok) {
    console.error(`capacity: ${catalog.failure.reason}`);
    return 1;
  }
  const files: [string, string][] = [
    [to.page, renderSimulator(snapshot.value, catalog.value, options.currency)],
  ];
  // The report the page was made from, beside it, so it is read once.
  if (to.saved !== null)
    files.push([to.saved, `${JSON.stringify(snapshot.value, null, 2)}\n`]);
  try {
    mkdirSync(dirname(to.page), { recursive: true });
    writePrivate(files);
  } catch (error) {
    console.error(
      `capacity: the page was not written: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  for (const line of capacityLines(snapshot.value)) console.log(line);
  if (to.saved !== null) console.log(`report: ${to.saved}`);
  console.log(to.page);
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
