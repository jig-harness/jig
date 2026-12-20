#!/usr/bin/env bun
/**
 * Verify the hosted Hub's independent contract cases
 * (design/hub-contract-cases/):
 *
 * 1. each case is well formed and maps to a registry operation, version and
 *    audience, to inventoried workflows and to an existing source document;
 * 2. each handwritten request passes the operation's request schema (or, for
 *    a case expecting `invalid-request`, fails it);
 * 3. each case passes against the subject (the stand-in's handlers mounted
 *    through the test-only route skeleton): its status, reply, state change
 *    and effects match, and its reply passes the reply schema;
 * 4. each deliberate fault (grant, field type, refusal, transaction) makes
 *    every case that names it fail, and every fault is named by a case.
 *
 * Usage: bun tools/design/verify-hub-contract-cases.ts [--root <dir>] [--json]
 * Exits 0 when every check passes, 1 when one fails, 2 on a usage error.
 */
import { resolve } from "node:path";
import { cli, optionValue } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import {
  type ContractCase,
  FAULTS,
  type Fault,
  loadCases,
  loadProtocol,
  mappingIssues,
  registryEntry,
  type Protocol,
  wireEntry,
} from "./hub-contract/cases.ts";
import { judge, type Observation } from "./hub-contract/judge.ts";
import type { ContractSubject } from "./hub-contract/stand-in.ts";
import { caseSubject } from "./hub-controllers/subject.ts";

export const CASES_DIR = "design/hub-contract-cases/cases";
const REFUSED_SCHEMA = "effects.schema.json#/$defs/effectRefusedReply";
const ERROR_SCHEMA = "common.schema.json#/$defs/errorEnvelope";

export interface Summary {
  readonly cases: number;
  readonly operations: string[];
  readonly failures: string[];
  /** The cases each deliberate fault made fail. */
  readonly faults: Record<Fault, string[]>;
  readonly elapsedMs: number;
  /** Time until the first failure was found, when one was. */
  readonly firstFailureMs: number | null;
}

/** The reply schema the observed reply must pass, by its kind. */
function replySchema(
  c: ContractCase,
  protocol: Protocol,
  kind: unknown,
): string | undefined {
  if (kind === "error") return ERROR_SCHEMA;
  if (kind === "effect.refused") return REFUSED_SCHEMA;
  const entry = wireEntry(c, protocol);
  return entry?.replyKind === kind ? entry?.replySchemaRef : undefined;
}

function replyIssues(
  c: ContractCase,
  protocol: Protocol,
  o: Observation,
): string[] {
  if (
    c.operation.audience === "webhooks" &&
    o.reply === undefined &&
    [200, 202].includes(o.status)
  )
    return [];
  const kind = isRecord(o.reply) ? o.reply.kind : undefined;
  const ref = replySchema(c, protocol, kind);
  if (!ref)
    return [`reply: ${String(kind)} is no reply of ${c.operation.opId}`];
  const errors = protocol.validate(ref, o.reply);
  if (errors === undefined) return [`reply: no schema ${ref}`];
  return errors.map((e) => `reply breaks ${ref}: ${e}`);
}

/** The route a case calls: its own, or the operation's registered route. */
function routeOf(c: ContractCase, protocol: Protocol): string {
  return c.request.route ?? registryEntry(c, protocol)?.route ?? "";
}

/** What a subject does with a case's request, from the case's given state. */
function observe(
  c: ContractCase,
  subject: ContractSubject,
  protocol: Protocol,
): Observation {
  return subject.invoke({
    route: routeOf(c, protocol),
    audience: c.operation.audience,
    clockMs: c.clockMs,
    state: structuredClone(c.given),
    caller: c.caller,
    body: structuredClone(c.request.body),
  });
}

/**
 * How a subject's answer departs from the case's expectation alone. A fault
 * counts as caught only here, so a case never catches a fault merely because
 * the reply also breaks its schema.
 */
export function judgeCase(
  c: ContractCase,
  subject: ContractSubject,
  protocol: Protocol,
): string[] {
  return judge(c.expect, c.given, observe(c, subject, protocol));
}

/** Every way a subject's handling of a case departs from it or the contract. */
export function runCase(
  c: ContractCase,
  subject: ContractSubject,
  protocol: Protocol,
): string[] {
  const observation = observe(c, subject, protocol);
  return [
    ...judge(c.expect, c.given, observation),
    ...replyIssues(c, protocol, observation),
  ];
}

export interface Options {
  readonly root: string;
  /** The subject a fault set makes; the stand-in's handlers on the test-only skeleton by default. */
  readonly subject?: (faults: readonly Fault[]) => ContractSubject;
}

function faultFailures(
  cases: readonly ContractCase[],
  failed: Record<Fault, string[]>,
): string[] {
  const failures: string[] = [];
  for (const fault of FAULTS) {
    const named = cases.filter((c) => c.catches.includes(fault));
    if (named.length === 0) failures.push(`fault ${fault}: no case names it`);
    for (const c of named)
      if (!failed[fault].includes(c.id))
        failures.push(`fault ${fault}: case ${c.id} still passes`);
  }
  return failures;
}

/** Run every check and summarize. */
export function verifyHubContractCases(options: Options): Summary {
  const started = performance.now();
  let firstFailureMs: number | null = null;
  const failures: string[] = [];
  const fail = (found: string[]): void => {
    if (found.length > 0 && firstFailureMs === null)
      firstFailureMs = performance.now() - started;
    failures.push(...found);
  };
  const make = options.subject ?? caseSubject(options.root);
  const { cases, issues } = loadCases(resolve(options.root, CASES_DIR));
  fail(issues);
  const protocol = loadProtocol(options.root);
  fail([...protocol.issues]);
  const runnable = cases.filter((c) => {
    const found = mappingIssues(c, protocol, options.root);
    fail(found);
    return found.length === 0;
  });
  const subject = make([]);
  for (const c of runnable)
    fail(runCase(c, subject, protocol).map((issue) => `${c.id}: ${issue}`));
  const faults = Object.fromEntries(
    FAULTS.map((fault) => {
      const faulty = make([fault]);
      return [
        fault,
        runnable
          .filter((c) => judgeCase(c, faulty, protocol).length > 0)
          .map((c) => c.id),
      ];
    }),
  ) as Record<Fault, string[]>;
  if (runnable.length === cases.length) fail(faultFailures(runnable, faults));
  return {
    cases: cases.length,
    operations: [...new Set(cases.map((c) => c.operation.opId))].sort((a, b) =>
      a.localeCompare(b),
    ),
    failures,
    faults,
    elapsedMs: performance.now() - started,
    firstFailureMs,
  };
}

function report(summary: Summary): string {
  const lines = [
    `${summary.cases} cases over ${summary.operations.length} operations (${summary.operations.join(", ")})`,
    ...FAULTS.map(
      (fault) =>
        `fault ${fault}: fails ${summary.faults[fault].join(", ") || "nothing"}`,
    ),
    `elapsed ${summary.elapsedMs.toFixed(0)} ms`,
  ];
  if (summary.failures.length === 0) return [...lines, "OK"].join("\n");
  return [
    ...lines,
    `first failure after ${summary.firstFailureMs?.toFixed(0)} ms`,
    ...summary.failures.map((f) => `FAIL ${f}`),
  ].join("\n");
}

const USAGE = "usage: verify-hub-contract-cases.ts [--root <dir>] [--json]";

function main(args: string[]): number {
  let root = resolve(import.meta.dir, "..", "..");
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root") root = resolve(optionValue(args, i++, USAGE));
    else if (args[i] === "--json") json = true;
    else {
      console.error(USAGE);
      return 2;
    }
  }
  const summary = verifyHubContractCases({ root });
  console.log(json ? JSON.stringify(summary, null, 2) : report(summary));
  return summary.failures.length === 0 ? 0 : 1;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
