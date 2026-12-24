#!/usr/bin/env bun
/**
 * Open a review thread with an agent's finding on one line of a pull request,
 * and mark the comment as the agent's own (`agent-mark.ts`), so that
 * resolve-thread.ts can tell it from a comment of the person whose login the
 * agent posts under. Prints the comment's URL.
 *
 * Usage: bun open-thread.ts <PR> --path <file> --line <n> [--side LEFT|RIGHT]
 *          --station <name> --run <id> --body-file finding.md
 *   --station  what opened it, for example the check that ran
 *   --run      which run of it, so a reader finds the evidence
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  fail,
  failFrom,
  runMain,
  writeCliStdout,
} from "../../../../../plugin/shared/cli.ts";
import { decodeJson, isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  AGENT_COMMENT_MARKER,
  isMarkName,
} from "../../shared/review-threads/agent-mark.ts";
import { ghOrExit, repoViewOrExit } from "../../shared/review-threads/gh.ts";
import {
  markComment,
  postedComment,
} from "../../shared/review-threads/mark-comment.ts";

const LABEL = "open-thread";
const USAGE =
  "usage: open-thread.ts <PR> --path <file> --line <n> [--side LEFT|RIGHT] --station <name> --run <id> --body-file <path>";

function parsed(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        path: { type: "string" },
        line: { type: "string" },
        side: { type: "string", default: "RIGHT" },
        station: { type: "string" },
        run: { type: "string" },
        "body-file": { type: "string" },
      },
    });
  } catch (error) {
    failFrom(error, 2, USAGE);
  }
}

const POSITIVE = /^[1-9]\d*$/;

/** The option's value, refused with the usage unless `valid` holds for it. */
function required(
  value: string | undefined,
  valid: (text: string) => boolean = (text) => text !== "",
): string {
  return value !== undefined && valid(value) ? value : fail(2, USAGE);
}

function markName(value: string | undefined): string {
  const name = required(value);
  return isMarkName(name)
    ? name
    : fail(
        2,
        `${LABEL}: --station and --run each name what opened the thread, in letters, digits and . _ : / -`,
      );
}

function findingText(file: string): string {
  const body = readFileSync(file, "utf8");
  if (body.trim() === "") fail(2, `${LABEL}: the finding is empty`);
  if (body.includes(`<!-- ${AGENT_COMMENT_MARKER}`))
    fail(
      2,
      `${LABEL}: the finding already holds a marker, which this script writes`,
    );
  return body;
}

function request(argv: string[]) {
  const { positionals, values } = parsed(argv);
  if (positionals.length !== 1) fail(2, USAGE);
  const number = (text: string) => POSITIVE.test(text);
  return {
    pr: required(positionals[0], number),
    path: required(values.path),
    line: Number(required(values.line, number)),
    side: required(values.side, (text) => ["LEFT", "RIGHT"].includes(text)),
    station: markName(values.station),
    run: markName(values.run),
    body: findingText(required(values["body-file"])),
  };
}

/** The open pull request's head, which the finding is written on. */
async function openHead(repository: string, pr: string): Promise<string> {
  const pull = decodeJson(
    await ghOrExit(LABEL, [
      "api",
      `repos/${repository}/pulls/${pr}`,
      "-q",
      "{state, head: .head.sha}",
    ]),
    isRecord,
    `pull request #${pr}`,
  );
  if (pull.state !== "open")
    fail(5, `${LABEL}: pull request #${pr} is not open; refusing mutation`);
  if (typeof pull.head !== "string")
    fail(1, `${LABEL}: cannot read the head of pull request #${pr}`);
  return pull.head;
}

export async function executeOpenThread(): Promise<number> {
  const { pr, station, run, ...finding } = request(process.argv.slice(2));
  const repository = (
    await repoViewOrExit(LABEL, [
      "--json",
      "owner,name",
      "-q",
      '.owner.login + "/" + .name',
    ])
  ).trim();
  const head = await openHead(repository, pr);
  const comment = postedComment(
    LABEL,
    await ghOrExit(
      LABEL,
      [
        "api",
        "-X",
        "POST",
        `repos/${repository}/pulls/${pr}/comments`,
        "--input",
        "-",
        "-q",
        "{node_id, id, html_url, body}",
      ],
      { stdin: JSON.stringify({ ...finding, commit_id: head }) },
    ),
  );
  await markComment(LABEL, repository, comment, {
    kind: "finding",
    station,
    run,
  });
  writeCliStdout(`${comment.url}\n`);
  return 0;
}

if (import.meta.main) runMain(LABEL, executeOpenThread);
