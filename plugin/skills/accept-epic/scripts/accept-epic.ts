#!/usr/bin/env bun
/**
 * The deterministic half of `/jig:accept-epic`: print a fresh snapshot of an
 * epic for a reviewing session, and post that session's verdict with its
 * `epic-acceptance-meta` envelope and last-line marker. It never closes the
 * epic, moves a tail or files an issue: closure is `epic-sweep.ts
 * --close-accepted` under a person's confirmation.
 *
 *   accept-epic.ts snapshot --epic <KEY> [--scope <file>]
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
import {
  type AcceptanceSnapshot,
  type IntegrationReader,
  readAcceptance,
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
  "Usage: accept-epic.ts snapshot --epic <key> [--scope <file>] | post --epic <key> --verdict <ACCEPT|ACCEPT-WITH-FOLLOWUPS|REJECT> --report <file> --snapshot <file> [--scope <file>]";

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

function validUsage(command: string, values: Map<string, string>): boolean {
  if (!values.has("epic")) return false;
  if (command === "snapshot")
    return (
      !values.has("verdict") && !values.has("report") && !values.has("snapshot")
    );
  if (command === "post")
    return (
      values.has("verdict") && values.has("report") && values.has("snapshot")
    );
  return false;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0] ?? "";
  const parsed = parseArgs(argv.slice(1), {
    flags: [],
    values: ["epic", "scope", "verdict", "report", "snapshot"],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const { values } = parsed.args;
  if (!validUsage(command, values)) {
    console.error(USAGE);
    return 2;
  }
  const verdict =
    command === "post" ? parseVerdict(values.get("verdict") as string) : null;
  if (command === "post" && verdict === null) {
    console.error(USAGE);
    return 2;
  }

  return failingAsError(false, async () => {
    const config = ownTrackerConfig();
    const root = consumerRoot();
    const raw = values.get("epic") as string;
    const key = issueKeysOf(config)?.normalize(raw) ?? null;
    if (key === null)
      throw new EpicSweepError(`${raw} is not an issue key of this tracker`);
    const tracker = openTracker(config, root);
    const options = {
      vocabulary: {
        labels: config.labels,
        states: config.states,
        statesByType: config.adapter === "jira" ? config.jira.statesByType : {},
      },
      scope: await scopeFor(values.get("scope"), key),
      integration: integrationAt(root),
    };
    if (verdict === null) {
      const { snapshot } = await readAcceptance(tracker, key, options);
      console.log(formatJson(snapshot));
      return 0;
    }
    const posted = await postVerdict(tracker as PostTracker, key, options, {
      verdict,
      report: await Bun.file(values.get("report") as string).text(),
      reviewed: (await readJson(
        values.get("snapshot") as string,
      )) as AcceptanceSnapshot,
      writer: localWriter("tracker"),
      at: currentIso(),
    });
    console.log(formatJson(posted));
    return 0;
  });
}

if (import.meta.main) runEntry(main);
