#!/usr/bin/env bun
/**
 * /jig:plan-epic CLI. Subcommands, in the order the skill runs them:
 *
 *   snapshot  <EPIC> --out <file>                         read the epic graph through the tracker port
 *   lint      --snapshot <file> [--maxPlanAgeDays N]      mechanical findings
 *   init-plan --snapshot <file> [--out <file>]            plan.json skeleton (keeps every live blocker)
 *   propose   --snapshot <file> --plan <file>             the changeset, split auto / needs-approval
 *   apply     <EPIC> --plan <file> [--approve <digest>]
 *   decision  --snapshot <file> --plan <file> [--attempt 1|2] [--out <file>]
 *                                                         the approval rows as one parked decision
 *   sweep     [--maxPlanAgeDays N] [--format json]        rank every open epic by plan health; no writes
 *
 * `apply` without `--approve` writes only the rows that apply on their own.
 * Exit codes (`lib/exits.ts`): 0 ok · 1 error · 2 usage or plan error ·
 * 3 drift (the approval or the tracker moved; nothing further written) ·
 * 4 partial apply or residue after apply · 5 to 12 a tracker failure class,
 * passed through unchanged · 13 lint found a blocking (`error`-severity)
 * finding · 14 apply's rows landed but the audit comment failed to post (see
 * the report for exactly what applied; it will not be retried) · 15 the
 * tracker changed the rendered plan section on save so its read-back could not
 * be verified (do not retry blindly; inspect the saved section first).
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { applyPlan, rowsToRun } from "./lib/apply.ts";
import {
  computeChangeset,
  digest,
  formatChangeset,
  liveEdges,
  plannedRun,
} from "./lib/changeset.ts";
import { approvalDecision } from "./lib/decision.ts";
import { EXIT, UsageError } from "./lib/exits.ts";
import { criticalPath, findCycle, pointsOf, restrict } from "./lib/graph.ts";
import {
  type InitPlacement,
  pendingNotices,
  placeNewChildren,
  recoveredGates,
  recoveredLanes,
} from "./lib/init-placed.ts";
import { lint } from "./lib/lint.ts";
import {
  carriesHumanLabel,
  isTerminal,
  knownIdentifierStates,
  type Plan,
  type Snapshot,
  UNREVIEWED_EDGE_REASON,
} from "./lib/model.ts";
import { runCli } from "./lib/failure.ts";
import { formatPlaced } from "./lib/placement.ts";
import { formatReport, planReport } from "./lib/report.ts";
import { checkPlan, PlanError, parsePlan } from "./lib/plan.ts";
import { readStamp, recoverPlan } from "./lib/render.ts";
import type { PlanEpicScope } from "./lib/settings.ts";
import { defaultRuntime, type Runtime } from "./lib/runtime.ts";
import { fetchSnapshot } from "./lib/tracker-read.ts";
import { main as sweepMain } from "./sweep.ts";

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UsageError(
      `cannot read ${path}: ${e instanceof Error ? e.message : e}`,
      { cause: e },
    );
  }
}

function loadSnapshot(path: string): Snapshot {
  const raw = readJson(path) as Snapshot;
  if (
    raw?.version !== 1 ||
    !Array.isArray(raw.children) ||
    typeof raw.settings !== "object"
  )
    throw new UsageError(`${path} is not a /jig:plan-epic snapshot`);
  return raw;
}

function loadPlan(path: string): Plan {
  return parsePlan(readJson(path));
}

type Prior = NonNullable<ReturnType<typeof recoverPlan>>;

/**
 * The recovered lanes that still hold an open child, a lane of its own for
 * each child added after planning that nothing ties to a sibling, and one
 * placeholder lane for the children no lane covers.
 */
function initLanes(
  open: string[],
  prior: Prior | null,
  placement: InitPlacement,
): Plan["lanes"] {
  const openSet = new Set(open);
  const lanes = [
    ...recoveredLanes(prior)
      .map((l) => ({
        name: l.name,
        issues: l.issues.filter((x) => openSet.has(x)),
      }))
      .filter((l) => l.issues.length > 0),
    ...placement.ownLanes,
  ];
  const laned = new Set(lanes.flatMap((l) => l.issues));
  const unlaned = open.filter((x) => !laned.has(x));
  if (unlaned.length > 0)
    lanes.push({ name: "TODO — assign by conflict surface", issues: unlaned });
  return lanes;
}

/**
 * Every live blocker touching an open child, with the reason recorded for it
 * (or the unreviewed placeholder), and the recorded conflict edges that have
 * no relation: a conflict edge has no native form, so the rendered section is
 * the only place that still holds it.
 */
function initEdges(
  snap: Snapshot,
  open: string[],
  prior: Prior | null,
): Plan["edges"] {
  const openSet = new Set(open);
  // A canceled-source blocker is stale and removed automatically
  // (plan-schema.md: "a blocker whose source is canceled is removed
  // without approval"); seeding it into the plan would make `apply` treat
  // it as intentionally kept, silencing that automatic cleanup unless the
  // agent notices and deletes it by hand.
  const edges: Plan["edges"] = liveEdges(snap)
    .filter((e) => !e.fromCanceled)
    .filter((e) => openSet.has(e.from) || openSet.has(e.to))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map((e) => ({
      from: e.from,
      to: e.to,
      ...(prior?.edgeReasons.get(`${e.from}>${e.to}`) ?? {
        kind: "dependency" as const,
        reason: UNREVIEWED_EDGE_REASON,
      }),
    }));
  // Resolves an outside-epic endpoint's state too, not just snap.children:
  // see knownIdentifierStates' own doc comment for the recurring gap this
  // closes (an outside-epic predecessor going canceled was previously
  // invisible here, so a stale conflict kept getting recovered forever).
  const identifierState = knownIdentifierStates(snap);
  const terminalEnd = (id: string) => {
    const state = identifierState.get(id);
    return state !== undefined && isTerminal(state);
  };
  for (const [key, e] of prior?.edgeReasons ?? []) {
    if (e.kind !== "conflict" || edges.some((x) => `${x.from}>${x.to}` === key))
      continue;
    const [from, to] = key.split(">") as [string, string];
    if (
      !terminalEnd(from) &&
      !terminalEnd(to) &&
      (openSet.has(from) || openSet.has(to))
    )
      edges.push({ from, to, ...e });
  }
  return edges;
}

/** The critical-path rationale to carry into the skeleton: the recorded one while the path is unchanged, else a placeholder. */
function initRationale(
  snap: Snapshot,
  open: string[],
  edges: Plan["edges"],
  prior: Prior | null,
): string | undefined {
  const byId = new Map(snap.children.map((child) => [child.identifier, child]));
  const inner = restrict(open, edges);
  const currentPath = findCycle(open, inner)
    ? null
    : criticalPath(open, inner, (id) => pointsOf(byId.get(id)?.size ?? null));
  if (currentPath && currentPath.path.length < 2) return undefined;
  const samePath =
    currentPath &&
    prior?.criticalPathWeight === currentPath.weight &&
    prior?.criticalPath?.length === currentPath.path.length &&
    prior.criticalPath.every((id, i) => id === currentPath.path[i]);
  if (samePath && prior?.criticalPathRationale)
    return prior.criticalPathRationale;
  const legacy =
    currentPath &&
    currentPath.path.length >= 2 &&
    readStamp(snap.epic.description)?.version === 1 &&
    prior
      ? `The ${currentPath.path.join(" → ")} chain carries ${currentPath.weight} size points and is the longest open dependency path.`
      : null;
  return legacy ?? "TODO — explain why this chain controls delivery";
}

/**
 * A plan.json to start from: every live blocker touching an open child, and
 * when the description already carries a rendered plan, the intent, lanes,
 * edge reasons, batches and notes recorded there. What cannot be recovered
 * stays a TODO placeholder, which `propose` refuses.
 */
export function initPlan(snap: Snapshot): Plan {
  const open = snap.children
    .filter((c) => !isTerminal(c.state))
    .map((c) => c.identifier);
  const openSet = new Set(open);
  const byId = new Map(snap.children.map((child) => [child.identifier, child]));
  const prior = recoverPlan(snap.epic.description);
  const placement = placeNewChildren(snap, open, prior);
  const edges = initEdges(snap, open, prior);
  const criticalPathRationale = initRationale(snap, open, edges, prior);
  return {
    epic: snap.epic.identifier,
    intent: prior?.intent ?? "TODO — one line: what the sequence achieves",
    ...(criticalPathRationale ? { criticalPathRationale } : {}),
    edges,
    lanes: initLanes(open, prior, placement),
    closures: [],
    // Recover the requested override, not the live priority: propagation can
    // make the latter equal a successor while the approved request was lower.
    priorityOverrides: (prior?.priorityOverrides ?? []).filter((o) =>
      openSet.has(o.issue),
    ),
    batches: (prior?.batches ?? [])
      .filter((b) => b.issues.filter((x) => openSet.has(x)).length >= 2)
      .map((b) => ({ ...b, issues: b.issues.filter((x) => openSet.has(x)) })),
    notes: prior?.notes ?? [],
    ...(recoveredGates(prior).length
      ? {
          gates: recoveredGates(prior).filter(
            (g) =>
              openSet.has(g.issue) &&
              !carriesHumanLabel(
                byId.get(g.issue)?.labels ?? [],
                snap.settings.hitlLabel,
              ),
          ),
        }
      : {}),
    ...(placement.placed.length > 0 ? { placed: placement.placed } : {}),
  };
}

/** What a subcommand reads from its command line and its surroundings. */
interface Invocation {
  cmd: string | undefined;
  values: {
    out?: string;
    snapshot?: string;
    plan?: string;
    approve?: string;
    attempt?: string;
    format?: string;
    maxPlanAgeDays?: string;
  };
  positionals: string[];
  out: (line: string) => void;
  runtime: Runtime;
}

const need = (inv: Invocation, v: string | undefined, flag: string): string => {
  if (!v) throw new UsageError(`${inv.cmd} needs --${flag}`);
  return v;
};

function epicArg(inv: Invocation): string {
  const given = inv.positionals[0];
  const key = given === undefined ? null : inv.runtime.normalizeKey(given);
  if (key === null)
    throw new UsageError(`${inv.cmd} needs an epic key (e.g. ENG-123 or #123)`);
  return key;
}

async function snapshotCommand(inv: Invocation): Promise<number> {
  const { runtime, values } = inv;
  const tracker = runtime.tracker();
  const snap = await fetchSnapshot(tracker, epicArg(inv), {
    ...runtime.readContext(tracker),
    nowMs: runtime.nowMs(),
  });
  writeFileSync(
    need(inv, values.out, "out"),
    `${JSON.stringify(snap, null, 2)}\n`,
  );
  inv.out(
    `${snap.epic.identifier}: ${snap.children.length} sub-issue(s) → ${values.out}`,
  );
  return EXIT.ok;
}

function lintCommand(inv: Invocation): number {
  const { runtime, values, out } = inv;
  const snap = loadSnapshot(need(inv, values.snapshot, "snapshot"));
  const maxAge =
    values.maxPlanAgeDays === undefined
      ? runtime.settings().maxPlanAgeDays
      : Number(values.maxPlanAgeDays);
  if (!Number.isFinite(maxAge) || maxAge < 0)
    throw new UsageError("--maxPlanAgeDays must be a non-negative number");
  const settings = runtime.settings();
  const findings = lint(snap, {
    maxAgeDays: maxAge,
    nowMs: runtime.nowMs(),
    scope: settings.scope,
    sizeBudget: settings.sizeBudget,
    sizeRanges: settings.sizeRanges,
  });
  if (values.format === "json") out(formatJson(findings));
  else if (findings.length === 0) out("No findings.");
  else
    for (const f of findings)
      out(
        `${f.severity.toUpperCase().padEnd(5)} ${f.code}${f.issue ? ` ${f.issue}` : ""} — ${f.message}`,
      );
  // Blocking errors stop planning; a missing epic priority is a warning
  // because plan.epicPriority is set after this lint step.
  return findings.some((f) => f.severity === "error") ? EXIT.blocking : EXIT.ok;
}

/** What the last render was holding back that `initPlan` cannot carry, for a person to read: printed with `--out`, never written into the plan. */
export function initNotices(snap: Snapshot): string[] {
  const open = snap.children
    .filter((c) => !isTerminal(c.state))
    .map((c) => c.identifier);
  return pendingNotices(open, recoverPlan(snap.epic.description));
}

function initPlanCommand(inv: Invocation): number {
  const snap = loadSnapshot(need(inv, inv.values.snapshot, "snapshot"));
  const skeleton = JSON.stringify(initPlan(snap), null, 2);
  if (inv.values.out === undefined) inv.out(skeleton);
  else {
    writeFileSync(inv.values.out, `${skeleton}\n`);
    inv.out(`plan skeleton → ${inv.values.out}`);
    for (const notice of initNotices(snap)) inv.out(`NOTE: ${notice}`);
  }
  return EXIT.ok;
}

/** The snapshot and plan files, checked against each other under the repository's scope settings. */
function checkedInputs(inv: Invocation): {
  snap: Snapshot;
  plan: Plan;
  scope: PlanEpicScope;
} {
  const snap = loadSnapshot(need(inv, inv.values.snapshot, "snapshot"));
  const plan = loadPlan(need(inv, inv.values.plan, "plan"));
  const scope = inv.runtime.settings().scope;
  const problems = checkPlan(snap, plan, scope);
  if (problems.length > 0)
    throw new PlanError(`plan.json problems:\n- ${problems.join("\n- ")}`);
  return { snap, plan, scope };
}

function proposeCommand(inv: Invocation): number {
  const { snap, plan, scope } = checkedInputs(inv);
  const cs = computeChangeset(snap, plan, undefined, { scope });
  const report = planReport(snap, plan, scope);
  inv.out(
    inv.values.format === "json"
      ? JSON.stringify(
          {
            ...cs,
            digest: digest(cs),
            placed: report.placed,
            scopeCandidates: report.scopeCandidates,
            movesWithoutRow: report.movesWithoutRow,
          },
          null,
          2,
        )
      : formatChangeset(cs, formatReport(report, scope)),
  );
  return EXIT.ok;
}

/** The changeset's approval rows as one `parked-decision/v1` record, printed or written to `--out`. */
function decisionCommand(inv: Invocation): number {
  const attempt = inv.values.attempt ?? "1";
  if (attempt !== "1" && attempt !== "2")
    throw new UsageError("--attempt must be 1 or 2");
  const { snap, plan, scope } = checkedInputs(inv);
  // The digest and the rows come from the changeset apply computes.
  const planned = plannedRun(snap, plan, scope, undefined, false);
  const decision = approvalDecision(
    planned.cs,
    attempt === "1" ? 1 : 2,
    rowsToRun(planned.run, false, planned.provisional),
  );
  if (decision === null)
    throw new UsageError(
      "no row needs approval, so there is no decision to park",
    );
  const text =
    inv.values.out === undefined
      ? formatJson(decision)
      : JSON.stringify(decision, null, 2);
  if (inv.values.out === undefined) inv.out(text);
  else {
    writeFileSync(inv.values.out, `${text}\n`);
    inv.out(`parked decision → ${inv.values.out}`);
  }
  return EXIT.ok;
}

/** What an apply reports: the rows written, those waiting, the children placed, and anything left over. */
function reportApply(
  inv: Invocation,
  r: Awaited<ReturnType<typeof applyPlan>>,
): void {
  const { out } = inv;
  out(
    `applied ${r.applied.length} row(s)${r.applied.length ? `:\n${r.applied.map((x) => `  - ${x.key}`).join("\n")}` : ""}`,
  );
  if (r.pendingApproval.length > 0)
    out(
      `${r.pendingApproval.length} row(s) await approval — re-run with --approve ${r.digest} after review (${
        r.provisional
          ? "the plan section was written without them, and each child they touch is held as a human gate until then"
          : "the plan section is written with them"
      })`,
    );
  for (const line of formatPlaced(r.placed)) out(line);
  // Independent failure paths: a business-rule rejection the tracker
  // applies after a write returned success, and a failed audit comment,
  // can both fire on the same apply, so both are reported.
  if (r.residue.length > 0)
    out(
      `RESIDUE — still differing after apply:\n${r.residue.map((x) => `  - ${x.key}`).join("\n")}`,
    );
  if (r.auditCommentError)
    out(
      `WARNING: the rows above applied, but the audit comment failed to post (${r.auditCommentError}); it will not be retried (the changeset has nothing left to diff). Post the summary on ${epicArg(inv)} by hand if it matters.`,
    );
}

async function applyCommand(inv: Invocation): Promise<number> {
  const { runtime, values } = inv;
  const plan = loadPlan(need(inv, values.plan, "plan"));
  if (/^TODO\b/.test(plan.intent))
    throw new UsageError("plan.json intent is still the TODO placeholder");
  const tracker = runtime.tracker();
  const r = await applyPlan(
    tracker,
    epicArg(inv),
    plan,
    values.approve ?? null,
    runtime.readContext(tracker),
    runtime.nowMs,
  );
  reportApply(inv, r);
  if (r.residue.length > 0) return EXIT.partial;
  if (r.auditCommentError) return EXIT.auditComment;
  return EXIT.ok;
}

export async function main(
  argv: string[],
  out: (line: string) => void = console.log,
  runtime: Runtime = defaultRuntime(),
): Promise<number> {
  const [cmd, ...rest] = argv;
  // `sweep` takes its own flag set and operates across many epics rather than
  // one, so it dispatches to ./sweep.ts's own `main` before the shared
  // `parseArgs` call below, which runs in `strict` mode.
  if (cmd === "sweep") return sweepMain(rest, out, runtime);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: "string" },
      snapshot: { type: "string" },
      plan: { type: "string" },
      approve: { type: "string" },
      attempt: { type: "string" },
      format: { type: "string" },
      maxPlanAgeDays: { type: "string" },
    },
  });
  const inv: Invocation = { cmd, values, positionals, out, runtime };
  switch (cmd) {
    case "snapshot":
      return snapshotCommand(inv);
    case "lint":
      return lintCommand(inv);
    case "init-plan":
      return initPlanCommand(inv);
    case "propose":
      return proposeCommand(inv);
    case "apply":
      return applyCommand(inv);
    case "decision":
      return decisionCommand(inv);
    default:
      throw new UsageError(
        `unknown subcommand "${cmd ?? ""}": snapshot | lint | init-plan | propose | apply | decision | sweep`,
      );
  }
}

if (import.meta.main) runCli(main);
