/** An epic with a recorded verdict and a person's reply, for the sweep's verdict-backed modes. */
import type { EpicVerdict } from "../../../../packages/harness/src/shared/epic-closure.ts";
import {
  formatVerdictComment,
  readAcceptance,
} from "../../../../packages/harness/src/shared/pickup/epic-acceptance.ts";
import type {
  AcceptedContext,
  closeAccepted,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-accepted.ts";
import type { ScopeAssessment } from "../../../../packages/harness/src/shared/pickup/epic-sweep-plan.ts";
import {
  issue,
  world,
} from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";

export const WRITER = { host: "sha256:0123456789abcdef" };
export const AT = "2026-12-14T00:00:00.000Z";

export type World = ReturnType<typeof world>;

/** Record a verdict comment for the epic as it stands, bypassing the poster's checks. */
export async function recordVerdict(
  w: World,
  verdict: EpicVerdict,
  fields: Parameters<World["addComment"]>[2] = {},
  report = verdict === "ACCEPT"
    ? "## Report\n\nMet."
    : "## Report\n\nMet.\n\n### Nothing proposed",
): Promise<string> {
  const { snapshot } = await readAcceptance(w.tracker, "#1", {
    ...w.options,
    scope: w.scope(),
  });
  return w.addComment(
    "#1",
    formatVerdictComment(snapshot, verdict, report, WRITER, AT),
    fields,
  );
}

export function context(
  w: World,
  scope: ScopeAssessment = w.scope(),
): AcceptedContext {
  return {
    tracker: w.tracker,
    vocabulary: w.vocabulary,
    personChecks: "#9",
    scope,
    integration: w.integration,
  };
}

export function finished(options: Parameters<typeof world>[0] = {}): World {
  const w = world(options);
  w.addChild("#2", "done");
  w.addChild("#3", "canceled");
  w.issues.set("#9", issue("#9", { title: "Standing person checks" }));
  return w;
}

export type Run = typeof closeAccepted;

/** Dry-run the mode and post the printed line as a person; the reply's link. */
export async function confirm(
  w: World,
  run: Run,
  scope?: ScopeAssessment,
): Promise<string> {
  const dry = await run(context(w, scope), "#1", undefined);
  return w.reply("#1", `Looks right.\n${String(dry.confirmation)}`);
}

/** Dry-run the mode, then confirm with the printed line and run it. */
export async function confirmed(w: World, run: Run, scope?: ScopeAssessment) {
  const reply = await confirm(w, run, scope);
  return run(context(w, scope), "#1", reply);
}

export type Method = Exclude<
  {
    [K in keyof World["tracker"]]: World["tracker"][K] extends (
      ...args: never[]
    ) => Promise<unknown>
      ? K
      : never;
  }[keyof World["tracker"]],
  undefined
>;

/** Run `act` around every call of a tracker method, before it or after it. */
export function around(
  w: World,
  method: Method,
  when: "before" | "after",
  act: (key: string, calls: number) => unknown,
): void {
  const tracker = w.tracker as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const original = tracker[method] as (typeof tracker)[string];
  let calls = 0;
  tracker[method] = async (...args) => {
    calls += 1;
    const key = String(args[0]);
    if (when === "before") await act(key, calls);
    const result = await original(...args);
    if (when === "after") await act(key, calls);
    return result;
  };
}

export const count = (w: World, action: string) =>
  w.actions.filter((entry) => entry === action).length;

/** An epic whose designed scope is delivered with a person check, an ordinary tail and operator steps. */
export function withFollowups(): World {
  const w = finished({
    labels: ["epic", "manual-ops"],
    description:
      "## Goal\n\nShip.\n\n## Operator Checklist\n\n- [ ] Rotate the key",
  });
  w.addChild("#5", "in_progress", ["hitl"]);
  w.addChild("#6", "todo", ["pr-followup"]);
  return w;
}

/** Act after every tracker write, numbered from 1 across all of them. */
export function afterWrites(
  w: World,
  act: (method: Method, key: string, writes: number) => unknown,
): void {
  let writes = 0;
  for (const method of [
    "relate",
    "postComment",
    "updateIssue",
    "transition",
  ] as const)
    around(w, method, "after", (key) => {
      writes += 1;
      return act(method, key, writes);
    });
}

export const TODO = { name: "Todo", type: "unstarted" } as const;
export const STARTED = { name: "In Progress", type: "started" } as const;

/** Remove one comment of the epic, as a person deletes it. */
export const withdraw = (w: World, url: string) =>
  w.comments.set(
    "#1",
    (w.comments.get("#1") ?? []).filter((comment) => comment.url !== url),
  );
