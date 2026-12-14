#!/usr/bin/env bun
/**
 * The deterministic half of `/jig:accept-epic`: print a fresh snapshot of an
 * epic for a reviewing session, and post that session's verdict with its
 * `epic-acceptance-meta` envelope and last-line marker. It never closes the
 * epic, moves a tail or files an issue: closure is `epic-sweep.ts
 * --close-accepted` under a person's confirmation.
 *
 *   accept-epic.ts snapshot --epic <KEY> [--scope <file>] [--out <file>]
 *   accept-epic.ts post --epic <KEY> --verdict <VERDICT> --report <file> --snapshot <file> [--scope <file>]
 */
import { consumerRoot } from "../../../shared/consumer.ts";
import { formatJson } from "../../../shared/json-out.ts";
import { localWriter } from "../../../shared/records/writer.ts";
import { currentIso } from "../../../shared/time.ts";
import {
  failingAsError,
  parseArgs,
  runEntry,
} from "../../do-item/scripts/lib/cli.ts";
import type { EpicVerdict } from "../../../shared/epic-closure.ts";
import {
  type IntegrationReader,
  readAcceptance,
  type SnapshotOptions,
} from "../../do-item/scripts/lib/epic-acceptance.ts";
import {
  entriesAt,
  fetchIntegrationHead,
} from "../../do-item/scripts/lib/epic-sweep-branch.ts";
import {
  EpicSweepError,
  readScopes,
  type ScopeAssessment,
} from "../../do-item/scripts/lib/epic-sweep-plan.ts";
import { ownTrackerConfig } from "../../do-item/scripts/lib/tracker/config.ts";
import { openTracker } from "../../do-item/scripts/lib/tracker/index.ts";
import { issueKeysOf } from "../../do-item/scripts/lib/tracker/keys.ts";
import { type PostTracker, parseVerdict, postVerdict } from "./lib/post.ts";

const USAGE =
  "Usage: accept-epic.ts snapshot --epic <key> [--scope <file>] [--out <file>] | post --epic <key> --verdict <ACCEPT|ACCEPT-WITH-FOLLOWUPS|REJECT> --report <file> --snapshot <file> [--scope <file>]";

async function readJson(path: string): Promise<unknown> {
  return Bun.file(path).json();
}

function integrationAt(root: string): IntegrationReader {
  return async (entries) => {
    const commit = await fetchIntegrationHead(root);
    return { commit, readEntry: await entriesAt(root, commit, entries) };
  };
}

async function scopeFor(
  path: string | undefined,
  key: string,
): Promise<ScopeAssessment | undefined> {
  if (path === undefined) return undefined;
  const scope = readScopes(await readJson(path)).get(key.toUpperCase());
  if (scope === undefined)
    throw new EpicSweepError(`the scope input has no entry for ${key}`);
  return scope;
}

type Command = "snapshot" | "post";
type Values = Map<string, string>;

/** What each command needs, refuses, and checks among its values. */
const COMMANDS: Record<
  Command,
  { need: string[]; forbid: string[]; valid: (values: Values) => boolean }
> = {
  snapshot: {
    need: ["epic"],
    forbid: ["verdict", "report", "snapshot"],
    valid: () => true,
  },
  post: {
    need: ["epic", "verdict", "report", "snapshot"],
    forbid: ["out"],
    valid: (values) => parseVerdict(values.get("verdict") ?? "") !== null,
  },
};

function validUsage(command: string, values: Values): command is Command {
  const rule = COMMANDS[command as Command] as
    | (typeof COMMANDS)[Command]
    | undefined;
  if (rule === undefined) return false;
  return (
    rule.need.every((name) => values.has(name)) &&
    rule.forbid.every((name) => !values.has(name)) &&
    rule.valid(values)
  );
}

interface Cli {
  command: Command;
  values: Values;
}

function parseCli(argv: string[]): Cli | { error: string } {
  const command = argv[0] ?? "";
  const parsed = parseArgs(argv.slice(1), {
    flags: [],
    values: ["epic", "scope", "verdict", "report", "snapshot", "out"],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) return { error: parsed.message };
  const { values } = parsed.args;
  if (!validUsage(command, values)) return { error: USAGE };
  return { command, values };
}

type Config = ReturnType<typeof ownTrackerConfig>;

function epicKey(config: Config, raw: string): string {
  const key = issueKeysOf(config)?.normalize(raw) ?? null;
  if (key === null)
    throw new EpicSweepError(`${raw} is not an issue key of this tracker`);
  return key;
}

async function snapshotOptions(
  config: Config,
  root: string,
  scope: string | undefined,
  key: string,
): Promise<SnapshotOptions> {
  return {
    vocabulary: {
      labels: config.labels,
      states: config.states,
      statesByType: config.adapter === "jira" ? config.jira.statesByType : {},
    },
    scope: await scopeFor(scope, key),
    integration: integrationAt(root),
  };
}

async function run({ command, values }: Cli): Promise<number> {
  const config = ownTrackerConfig();
  const root = consumerRoot();
  const key = epicKey(config, values.get("epic") as string);
  const tracker = openTracker(config, root);
  const options = await snapshotOptions(config, root, values.get("scope"), key);
  if (command === "snapshot") {
    const { snapshot } = await readAcceptance(tracker, key, options);
    const out = values.get("out");
    if (out === undefined) console.log(formatJson(snapshot));
    else await Bun.write(out, formatJson(snapshot));
    return 0;
  }
  const posted = await postVerdict(tracker as PostTracker, key, options, {
    verdict: parseVerdict(values.get("verdict") as string) as EpicVerdict,
    report: await Bun.file(values.get("report") as string).text(),
    reviewed: await readJson(values.get("snapshot") as string),
    writer: localWriter("tracker"),
    at: currentIso(),
  });
  console.log(formatJson(posted));
  return 0;
}

async function main(): Promise<number> {
  const cli = parseCli(process.argv.slice(2));
  if ("error" in cli) {
    console.error(cli.error);
    return 2;
  }
  return failingAsError(false, () => run(cli));
}

if (import.meta.main) runEntry(main);
