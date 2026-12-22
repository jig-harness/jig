import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { WorkOfferTarget } from "@jig/protocol/contract";
import { affectedWorkIds } from "../affected.ts";
import { evaluateEligibility } from "../evaluator.ts";
import type { RepoState, WorkActionKind, WorkItemState } from "../types.ts";

interface ParityObserve {
  type: "observe";
  at: number;
  target: string;
  item: string;
  revision: number;
  attempt?: number;
  task: string;
  state: "ready" | "waiting" | "done";
  blockedBy?: string[];
  hold?: boolean;
  question?: string;
  answer?: string;
}

type ParityEvent =
  | ParityObserve
  | { type: "grant"; at: number; actor: string; targets: string[] }
  | { type: "fence"; at: number; writer: string }
  | {
      type: "settle";
      at: number;
      effect: string;
      outcome: "applied" | "absent";
    }
  | { type: "fleet"; at: number; state: "running" | "stopped" }
  | { type: "hub"; at: number; state: "up" | "down" }
  | { type: "lose-reply"; at: number; effect: string }
  | { type: "crash"; at: number }
  | { type: "exercise"; at: number }
  | {
      type: "expect";
      at: number;
      paused?: string[];
      visible?: string[];
      effects?: string[];
    };

interface ParityCase {
  id: string;
  title: string;
  clock: string;
  enrollment: {
    targets: { id: string; receiver: string }[];
    grants: Record<string, string[]>;
  };
  prior?: {
    writers: { id: string; targets: string[] }[];
    holds: { work: string }[];
    uncertain: { effect: string; work: string }[];
  };
  events: ParityEvent[];
  baseline: {
    work: { id: string; status: string }[];
    blockers: { id: string; work: string; reason: string }[];
    decisions: { id: string; state: string }[];
    receipts: { id: string; outcome: string }[];
    effects: { id: string; receiver: string; work: string }[];
  };
  differences: Array<{
    dimension: "work" | "blockers" | "decisions" | "receipts" | "effects";
    id: string;
    class: string;
    baseline: Record<string, string> | null;
    candidate: Record<string, string> | null;
  }>;
}

const SHA = "a".repeat(40);

function loadCase(name: string): ParityCase {
  return JSON.parse(
    readFileSync(
      new URL(
        `../../../../../../design/hub-parity/cases/${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  ) as ParityCase;
}

function toActionKind(task: string): WorkActionKind {
  switch (task) {
    case "pickup":
      return "pickup";
    case "review.respond":
      return "review.respond";
    case "ci.repair":
      return "ci.repair";
    case "conflict.resolve":
      return "conflict.resolve";
    case "followup.settle":
      return "followup.execute";
    default:
      return "pickup";
  }
}

function toTarget(event: ParityObserve): WorkOfferTarget {
  const kind = toActionKind(event.task);
  if (kind === "pickup") {
    return { targetKind: "pickup", itemId: event.item, baseSha: SHA };
  }
  const prNum = Number(event.item.replace(/\D+/g, "")) || 1;
  if (kind === "followup.execute") {
    return {
      targetKind: "followup",
      prNumber: prNum,
      mergeSha: SHA,
      owedArms: ["tracker"],
    };
  }
  return {
    targetKind: "pr-branch",
    prNumber: prNum,
    branch: `branch-${event.item}`,
    headSha: SHA,
    baseSha: SHA,
  };
}

/**
 * Thin replay harness driving the pure `evaluateEligibility` function over the
 * recorded parity scenarios in `design/hub-parity/cases/*.json`.
 */
function replayWithEvaluator(scenario: ParityCase) {
  const baseMs = Date.parse(scenario.clock);
  const enrolled = new Set(scenario.enrollment.targets.map((t) => t.id));
  const receiverOf = new Map(
    scenario.enrollment.targets.map((t) => [t.id, t.receiver]),
  );
  const grants = new Map<string, Set<string>>(
    Object.entries(scenario.enrollment.grants).map(([actor, targets]) => [
      actor,
      new Set(targets),
    ]),
  );
  const priorWriters = scenario.prior?.writers ?? [];
  const fencedWriters = new Set<string>();
  const carriedHolds = new Set(
    (scenario.prior?.holds ?? []).map((h) => h.work),
  );
  const uncertain = new Map<string, string>(
    (scenario.prior?.uncertain ?? []).map((u) => [u.effect, u.work]),
  );
  const inherited = new Set(
    (scenario.prior?.uncertain ?? []).map((u) => u.effect),
  );
  const lostReplies = new Set<string>();
  const sent = new Map<string, "applied" | "possibly-sent">();
  const asked = new Set<string>();
  const deliveries: Array<{ id: string; receiver: string; work: string }> = [];
  const observations = new Map<
    string,
    ParityObserve & { generation: number }
  >();

  let hubUp = true;
  let fleetState: "running" | "stopped" = "running";

  const buildInput = (nowMs: number) => {
    const coordinatorGrant = grants.get("coordinator") ?? new Set<string>();
    const repos: RepoState[] = scenario.enrollment.targets.map((t) => ({
      repo: t.id,
      enrolled: true,
      coordinatorGranted: coordinatorGrant.has(t.id),
      defaultBranchSha: SHA,
      unfencedPriorWriters: priorWriters
        .filter((w) => w.targets.includes(t.id) && !fencedWriters.has(w.id))
        .map((w) => w.id),
      unsettledInheritedEffects: [...inherited].filter((effect) =>
        (uncertain.get(effect) ?? "").startsWith(`${t.id}#`),
      ),
    }));

    const items: WorkItemState[] = [...observations.values()].map((obs) => {
      const workId = `${obs.target}#${obs.item}`;
      const attempt = obs.attempt ?? 1;
      const effectId = `${obs.task}:${workId}@${attempt}`;
      const decisionId =
        obs.question !== undefined ? `${workId}?${obs.question}` : undefined;
      return {
        workId,
        repo: obs.target,
        itemId: obs.item,
        actionKind: toActionKind(obs.task),
        target: toTarget(obs),
        state: obs.state,
        evidenceRevision: obs.revision,
        evaluationGeneration: obs.generation,
        attempt,
        ...(obs.blockedBy !== undefined ? { blockedBy: obs.blockedBy } : {}),
        ...(obs.hold !== undefined ? { hold: obs.hold } : {}),
        carriedHold: carriedHolds.has(workId),
        ...(obs.question !== undefined ? { question: obs.question } : {}),
        ...(obs.answer !== undefined ? { answer: obs.answer } : {}),
        questionAlreadyAsked: decisionId !== undefined && asked.has(decisionId),
        hasUncertainEffect: [...uncertain.values()].includes(workId),
        alreadyApplied: sent.get(effectId) === "applied",
      };
    });

    return { nowMs, hubUp, fleetState, repos, items };
  };

  const stepEvaluate = (nowMs: number) => {
    const input = buildInput(nowMs);
    const result = evaluateEligibility(input);

    // Emit due human-decision notices.
    for (const duty of result.duties) {
      if (duty.target.dutyKind !== "notice") continue;
      const decision = duty.target.occurrenceId;
      if (asked.has(decision)) continue;
      asked.add(decision);
      const effectId = `duty.notice:${decision}`;
      deliveries.push({
        id: effectId,
        receiver: receiverOf.get(duty.repo) ?? "",
        work: duty.workId,
      });
      sent.set(effectId, "applied");
    }

    // Emit eligible work offers.
    for (const offer of result.offers) {
      const obs = observations.get(offer.workId);
      if (obs === undefined) continue;
      obs.generation = offer.evaluationGeneration;
      const effectId = `${obs.task}:${offer.workId}@${offer.attempt}`;
      if (sent.has(effectId)) continue;
      deliveries.push({
        id: effectId,
        receiver: receiverOf.get(offer.repo) ?? "",
        work: offer.workId,
      });
      if (lostReplies.delete(effectId)) {
        sent.set(effectId, "possibly-sent");
        uncertain.set(effectId, offer.workId);
      } else {
        sent.set(effectId, "applied");
      }
    }
  };

  for (const event of scenario.events) {
    const nowMs = baseMs + event.at * 1_000;
    if (event.type === "expect") {
      const viewerGrant = grants.get("viewer") ?? new Set<string>();
      if (event.paused !== undefined) {
        const paused = buildInput(nowMs)
          .repos.filter(
            (r) =>
              (r.unfencedPriorWriters?.length ?? 0) > 0 ||
              (r.unsettledInheritedEffects?.length ?? 0) > 0,
          )
          .map((r) => r.repo)
          .sort();
        expect(paused).toEqual([...event.paused].sort());
      }
      if (event.visible !== undefined) {
        const visible = [...observations.keys()]
          .filter((workId) => viewerGrant.has(workId.split("#")[0] ?? ""))
          .sort();
        expect(visible).toEqual([...event.visible].sort());
      }
      if (event.effects !== undefined) {
        expect(deliveries.map((d) => d.id).sort()).toEqual(
          [...event.effects].sort(),
        );
      }
      continue;
    }

    switch (event.type) {
      case "observe": {
        if (!enrolled.has(event.target)) break;
        const workId = `${event.target}#${event.item}`;
        const existing = observations.get(workId);
        // Out-of-order older revisions change nothing.
        if (existing !== undefined && existing.revision >= event.revision)
          break;
        observations.set(workId, {
          ...event,
          generation: existing?.generation ?? 0,
        });
        if (carriedHolds.has(workId) && event.hold === false) {
          carriedHolds.delete(workId);
        }
        // Verify targeted refresh identifies the changed item.
        const touched = affectedWorkIds(
          buildInput(nowMs),
          {
            kind: "tracker-changed",
            repo: event.target,
            workId,
            itemId: event.item,
          },
          buildInput(nowMs),
        );
        expect(touched).toContain(workId);
        break;
      }
      case "grant":
        grants.set(event.actor, new Set(event.targets));
        break;
      case "fence":
        fencedWriters.add(event.writer);
        break;
      case "settle":
        uncertain.delete(event.effect);
        inherited.delete(event.effect);
        if (event.outcome === "applied") sent.set(event.effect, "applied");
        else sent.delete(event.effect);
        break;
      case "fleet":
        fleetState = event.state;
        break;
      case "hub":
        hubUp = event.state === "up";
        break;
      case "lose-reply":
        lostReplies.add(event.effect);
        break;
      case "crash":
        lostReplies.clear();
        break;
      case "exercise":
        continue;
    }
    stepEvaluate(nowMs);
  }

  // Re-evaluate once at the end to collect final statuses & blockers from the evaluator.
  const finalMs = baseMs + ((scenario.events.at(-1)?.at ?? 0) + 1) * 1_000;
  const lastResult = evaluateEligibility(buildInput(finalMs));
  const waitingById = new Map(lastResult.waiting.map((w) => [w.workId, w]));
  const coordinatorGrant = grants.get("coordinator") ?? new Set<string>();

  const mapBlockerStrings = (workId: string): string[] => {
    const w = waitingById.get(workId);
    if (w === undefined) return [];
    const out: string[] = [];
    for (const r of w.reasons) {
      if (r.code === "blocked-by") {
        for (const dep of r.blockerIds) out.push(`blocked-by:${dep}`);
      } else if (r.code === "held") out.push("hold");
      else if (r.code === "decision-pending") out.push("decision");
      else if (r.code === "target-paused") out.push("paused");
      else if (r.code === "uncertain-effect") out.push("uncertain");
      else if (r.code === "hub-down") out.push("hub-down");
      else if (r.code === "fleet-stopped") out.push("fleet-stopped");
      else if (r.code === "not-granted") out.push("not-granted");
    }
    return [...new Set(out)];
  };

  const grantedObs = [...observations.values()].filter((obs) =>
    coordinatorGrant.has(obs.target),
  );
  const candidateOutcome = {
    work: grantedObs.map((obs) => {
      const id = `${obs.target}#${obs.item}`;
      const eff = `${obs.task}:${id}@${obs.attempt ?? 1}`;
      const status =
        obs.state === "done"
          ? "done"
          : sent.get(eff) === "applied"
            ? "started"
            : mapBlockerStrings(id).length > 0
              ? "blocked"
              : "waiting";
      return { id, status };
    }),
    blockers: grantedObs.flatMap((obs) => {
      const id = `${obs.target}#${obs.item}`;
      return mapBlockerStrings(id).map((reason) => ({
        id: `${id}/${reason}`,
        work: id,
        reason,
      }));
    }),
    decisions: grantedObs
      .filter((obs) => obs.question !== undefined)
      .map((obs) => ({
        id: `${obs.target}#${obs.item}?${obs.question}`,
        state: obs.answer !== undefined ? "answered" : "pending",
      })),
    receipts: [...sent.entries()].map(
      ([id, outcome]): { id: string; outcome: string } => ({ id, outcome }),
    ),
    effects: deliveries,
  };

  return candidateOutcome;
}

/** Apply a case's declared differences to its baseline to derive expected candidate outcome. */
function expectedOutcomeOf(scenario: ParityCase) {
  const byDim = {
    work: new Map(scenario.baseline.work.map((r) => [r.id, r])),
    blockers: new Map(scenario.baseline.blockers.map((r) => [r.id, r])),
    decisions: new Map(scenario.baseline.decisions.map((r) => [r.id, r])),
    receipts: new Map(scenario.baseline.receipts.map((r) => [r.id, r])),
    effects: new Map(scenario.baseline.effects.map((r) => [r.id, r])),
  };
  for (const diff of scenario.differences) {
    const map = byDim[diff.dimension] as Map<string, Record<string, string>>;
    if (diff.candidate === null) map.delete(diff.id);
    else map.set(diff.id, diff.candidate);
  }
  const sortById = <T extends { id: string }>(rows: T[]) =>
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    work: sortById([...byDim.work.values()]),
    blockers: sortById([...byDim.blockers.values()]),
    decisions: sortById([...byDim.decisions.values()]),
    receipts: sortById([...byDim.receipts.values()]),
    effects: sortById([...byDim.effects.values()]),
  };
}

// Pure work-eligibility parity cases. `owner-duties.json` and `release-rerun.json`
// exercise host owner-duty orchestration and release-rerun authorization (#3532/#3832).
const PARITY_CASES = [
  "pickup",
  "fresh-startup",
  "overlap-takeover",
  "reordered-events",
  "stopped-fleet",
  "hub-outage",
  "narrower-grant",
  "pending-decision-recovery",
  "lost-reply",
  "drive-round",
  "followup-settle",
  "local-work",
] as const;

describe("hub eligibility evaluator parity cases", () => {
  for (const name of PARITY_CASES) {
    test(`matches parity case: ${name}`, () => {
      const scenario = loadCase(name);
      const got = replayWithEvaluator(scenario);
      const want = expectedOutcomeOf(scenario);
      const sortById = <T extends { id: string }>(rows: T[]) =>
        [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      expect(sortById(got.work)).toEqual(want.work);
      expect(sortById(got.blockers)).toEqual(want.blockers);
      expect(sortById(got.decisions)).toEqual(want.decisions);
      expect(sortById(got.receipts)).toEqual(want.receipts);
      expect(sortById(got.effects)).toEqual(want.effects);
    });
  }
});
