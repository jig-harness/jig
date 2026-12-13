#!/usr/bin/env bun
/** Read, inspect and submit one owner-local steward run under its launch token. */
import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { runMain, ExitError } from "../../../shared/cli.ts";
import { formatJson, isPrettyJson } from "../../../shared/json-out.ts";
import { readRecord, readEnded } from "../../../dispatch/lib/launches.ts";
import { enterReader } from "../../../dispatch/lib/state.ts";
import {
  readStewardDigest,
  submitStewardRecords,
} from "../../../dispatch/lib/steward.ts";
import {
  inspectStewardDigest,
  summarizeStewardDigest,
} from "../../../dispatch/lib/steward-digest-view.ts";

const USAGE =
  "usage: steward.ts read <launch-id> <token> [--full] [--pretty] | inspect <launch-id> <token> <target-or-record-id> [--pretty] | submit <launch-id> <token> --input <json-file>";

function stop(message: string, cause?: unknown): never {
  console.error(message);
  throw new ExitError(2, message, { cause });
}

type Command = "read" | "inspect" | "submit";

function argumentsOf(): {
  command: Command;
  id: string;
  token: string;
  rest: string[];
} {
  const [command, id, token, ...rest] = process.argv.slice(2);
  if (!id || !token || !["read", "inspect", "submit"].includes(command ?? ""))
    stop(USAGE);
  return { command: command as Command, id, token, rest };
}

function authorize(id: string, token: string): void {
  const record = readRecord(id);
  const given = Buffer.from(token);
  const expected = Buffer.from(record?.token ?? "");
  if (
    record?.action !== "steward" ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected) ||
    readEnded(id) !== null
  )
    stop("the steward launch or its live token could not be verified");
}

function readSubmission(file: string): unknown {
  try {
    return JSON.parse(boundedText(file));
  } catch (cause) {
    if (cause instanceof ExitError) throw cause;
    stop("the steward submission is not a readable JSON file", cause);
  }
}

function boundedText(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) stop("the steward submission must be a regular file");
    if (stat.size > 500_000) stop("the steward submission is too large");
    const bytes = Buffer.alloc(500_001);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > 500_000) stop("the steward submission is too large");
    return bytes.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readCommand(id: string, rest: string[]): void {
  const unknown = rest.find((a) => a !== "--full" && a !== "--pretty");
  if (unknown !== undefined) stop("read accepts only --full and --pretty");
  const digest = readStewardDigest(id);
  if (!digest.ok) stop(digest.failure.reason);
  const out = rest.includes("--full")
    ? digest.value
    : summarizeStewardDigest(digest.value);
  console.log(formatJson(out, rest.includes("--pretty") || isPrettyJson([])));
}

function inspectCommand(id: string, rest: string[]): void {
  const flags = rest.filter((a) => a.startsWith("--"));
  const positionals = rest.filter((a) => !a.startsWith("--"));
  if (flags.some((f) => f !== "--pretty") || positionals.length !== 1)
    stop("inspect takes one <target-or-record-id> and optional --pretty");
  const digest = readStewardDigest(id);
  if (!digest.ok) stop(digest.failure.reason);
  const target = positionals[0] as string;
  const found = inspectStewardDigest(digest.value, target);
  if (found === null) stop(`no steward digest entry matches ${target}`);
  console.log(
    formatJson(found, flags.includes("--pretty") || isPrettyJson([])),
  );
}

function submitCommand(id: string, rest: string[]): void {
  const [flag, file, ...extra] = rest;
  if (flag !== "--input" || !file || extra.length > 0)
    stop("submit requires --input <json-file>");
  const kept = submitStewardRecords(id, readSubmission(file));
  if (!kept.ok) stop(kept.failure.reason);
  if (kept.value !== "submitted")
    stop(
      kept.value === "already-submitted"
        ? "the steward submission was already accepted"
        : "the steward launch no longer exists",
    );
  console.log(JSON.stringify({ submitted: true }));
}

const HANDLERS: Record<Command, (id: string, rest: string[]) => void> = {
  read: readCommand,
  inspect: inspectCommand,
  submit: submitCommand,
};

async function main(): Promise<number> {
  const { command, id, token, rest } = argumentsOf();
  if (command !== "submit") enterReader();
  authorize(id, token);
  HANDLERS[command](id, rest);
  return 0;
}
runMain("jig-steward", main);
