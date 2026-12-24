#!/usr/bin/env bun
/**
 * Open a review thread with an agent's finding on one line of a pull request,
 * and leave its receipt on this machine (`agent-receipts.ts`), so that
 * resolve-thread.ts can tell it from a comment of the person whose login the
 * agent posts under. Prints the comment's URL.
 *
 * Usage: bun open-thread.ts <PR> --commit <sha> --path <file> --line <n>
 *          [--side LEFT|RIGHT] --station <name> --run <id> --body-file finding.md
 *   --commit   the commit the finding was read on; refused once the head moved,
 *              since the line may hold other code there
 *   --station  what opened it, for example the check that ran
 *   --run      which run of it, so a reader finds the evidence
 * A hidden marker in the comment names both. It is for readers: what the
 * resolver trusts is the receipt.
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
import { ghOrExit, repoViewOrExit } from "../../shared/review-threads/gh.ts";
import { assertPostAllowed, recordPosted, replyGh } from "./reply-to-thread.ts";

const LABEL = "open-thread";
const USAGE =
  "usage: open-thread.ts <PR> --commit <sha> --path <file> --line <n> [--side LEFT|RIGHT] --station <name> --run <id> --body-file <path>";

function parsed(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        commit: { type: "string" },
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

const AGENT_COMMENT_MARKER = "jig:agent-comment";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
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
  return NAME.test(name)
    ? name
    : fail(
        2,
        `${LABEL}: --station and --run each name what opened the thread, in letters, digits and . _ : / -`,
      );
}

function findingText(file: string): string {
  const body = readFileSync(file, "utf8");
  if (body.trim() === "") fail(2, `${LABEL}: the finding is empty`);
  return body;
}

function request(argv: string[]) {
  const { positionals, values } = parsed(argv);
  if (positionals.length !== 1) fail(2, USAGE);
  const number = (text: string) => POSITIVE.test(text);
  return {
    pr: required(positionals[0], number),
    commit_id: required(values.commit, (text) => /^[0-9a-f]{40}$/.test(text)),
    path: required(values.path),
    line: Number(required(values.line, number)),
    side: required(values.side, (text) => ["LEFT", "RIGHT"].includes(text)),
    station: markName(values.station),
    run: markName(values.run),
    body: findingText(required(values["body-file"])),
  };
}

/** Refuse unless the pull request is open and its head is the commit that was read. */
async function assertOpenAt(
  repository: string,
  pr: string,
  commit: string,
): Promise<void> {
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
  if (pull.head !== commit)
    fail(
      1,
      `${LABEL}: the head of pull request #${pr} is ${String(pull.head)}, not the ${commit} the finding was read on; read the finding again on the head`,
    );
}

export async function executeOpenThread(): Promise<number> {
  const { pr, station, run, body, ...finding } = request(process.argv.slice(2));
  const repository = (
    await repoViewOrExit(LABEL, [
      "--json",
      "owner,name",
      "-q",
      '.owner.login + "/" + .name',
    ])
  ).trim();
  // Read right before the write; the lease fence comes last, as for a reply.
  await assertOpenAt(repository, pr, finding.commit_id);
  const r = await replyGh(
    [
      "api",
      "-X",
      "POST",
      `repos/${repository}/pulls/${pr}/comments`,
      "--input",
      "-",
      "-q",
      ".html_url, ({id: .node_id, body} | tojson)",
    ],
    {
      stdin: JSON.stringify({
        ...finding,
        body: `${body.trimEnd()}\n\n<!-- ${AGENT_COMMENT_MARKER} station=${station} run=${run} -->`,
      }),
      stderr: "inherit",
      beforeStart: () => assertPostAllowed("open-thread.ts (drive lease)"),
    },
  );
  if (r.timedOut)
    fail(
      1,
      `${LABEL}: gh api was killed by the GH_CALL_TIMEOUT deadline; look at the pull request before posting again`,
    );
  if (r.code !== 0) return r.code;
  const [url = "", stored = ""] = r.stdout.split("\n");
  writeCliStdout(`${url}\n`);
  recordPosted(LABEL, url, stored, { kind: "finding" });
  return 0;
}

if (import.meta.main) runMain(LABEL, executeOpenThread);
