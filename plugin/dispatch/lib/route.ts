/**
 * The model and effort a pickup's session starts on: the item's route, as
 * `do-item`'s own `determine_route.ts` derives it, run in the item's new
 * workspace (a branch from the repository's base, so it reads the default
 * branch's settings) for the agent the session runs in: the admitted
 * account's vendor, Claude Code (`routing.models.claude-code`) or Codex
 * (`routing.models.codex`, `routing.efforts.codex`), each cell the `pickup`
 * row of `routing.stages` sets taking its place. Only a repository that
 * declares `routing` gets a route applied; without one, or when the route
 * cannot be derived, the session starts on the agent's own defaults and the
 * launch says why.
 */
import { resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { run } from "../../shared/proc.ts";
import type { PoolIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  type HarnessName,
  harnessOrDefault,
  isSessionMarker,
} from "../../shared/agent-harness/index.ts";

const DETERMINE_ROUTE = resolve(
  import.meta.dir,
  "../../skills/do-item/scripts/determine_route.ts",
);
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

export interface PickupRoute {
  agent: string | null;
  model: string | null;
  effort: string | null;
  /** How the route was found, for the launch's report. */
  detail: string;
}

/**
 * The environment the route is derived in: the one the harness of
 * `account`'s vendor sets in its own sessions (Claude Code's `CLAUDECODE`,
 * Codex's `CODEX_HOME`, the account's own directory), with every registered
 * harness's markers removed, so the route is translated for the agent the
 * session runs in.
 */
function harnessEnvironment(account: {
  vendor: HarnessName;
  configDir: string;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env))
    if (isSessionMarker(name)) delete env[name];
  const harness = harnessOrDefault(account.vendor);
  Object.assign(env, harness.environment.sessionMarkers(account.configDir));
  // The route's own detector knows only the built-in harnesses' markers, so
  // the registered harness names its runtime.
  env.JIG_ROUTE_RUNTIME = harness.runtime;
  return env;
}

/** Parse `determine_route.ts`'s JSON output into a `PickupRoute`. */
function parsePickupRoute(
  stdout: string,
  vendor: HarnessName,
  none: (why: string) => PickupRoute,
): PickupRoute {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    swallow(error, "determine_route.ts output did not parse as JSON");
    parsed = null;
  }
  if (!isRecord(parsed))
    return none("no route (determine_route.ts printed no route)");
  const label = harnessOrDefault(vendor).label;
  if (parsed.declared !== true)
    return none(`the repository declares no routing: ${label}'s defaults`);
  const agent =
    typeof parsed.agent === "string" && parsed.agent !== ""
      ? parsed.agent
      : null;
  // The model the runtime takes: Codex's model id for a family alias.
  const model =
    typeof parsed.runtime_model === "string"
      ? parsed.runtime_model
      : typeof parsed.model === "string"
        ? parsed.model
        : null;
  const effort =
    typeof parsed.runtime_effort === "string" ? parsed.runtime_effort : null;
  // Where the model came from (`model: <m> (<field>)`), so the receipt says
  // whether a stage row or the all-stages row proposed it.
  const source = Array.isArray(parsed.reasons)
    ? parsed.reasons.find(
        (r): r is string => typeof r === "string" && r.startsWith("model: "),
      )
    : undefined;
  return {
    agent,
    model,
    effort,
    detail: `proposed implementer route ${String(parsed.tier)} for ${label}, ${effort ?? "default effort"}, ${model ?? "default model"}${source === undefined ? "" : ` [${source}]`}`,
  };
}

/** The route for `issue`, derived in `workspace`, for the agent of `account`'s vendor. */
export async function pickupRoute(
  issue: Pick<PoolIssue, "title" | "labels"> &
    Partial<Pick<PoolIssue, "type" | "size">>,
  workspace: string,
  timeoutSec: number,
  account: { vendor: HarnessName; configDir: string },
): Promise<PickupRoute> {
  // The workspace's own bunfig and env files are not this process's to load.
  const argv = [
    process.execPath,
    "--no-env-file",
    `--config=${BUNFIG}`,
    DETERMINE_ROUTE,
    "-",
  ];
  const done = await run(argv, {
    cwd: workspace,
    // The type and size facets the pool read, so the complexity tier is
    // derived from them as do-item's own read would.
    stdin: JSON.stringify({
      type: issue.type ?? null,
      ...(issue.size === undefined ? {} : { size: issue.size }),
      title: issue.title,
      labels: issue.labels,
      nativeType: null,
    }),
    // The route is the one for the runtime the session runs in.
    env: harnessEnvironment(account),
    timeoutSec,
    stderr: "pipe",
  });
  const none = (why: string): PickupRoute => ({
    agent: null,
    model: null,
    effort: null,
    detail: why,
  });
  if (done.code !== 0)
    return none(
      `no route (determine_route.ts exit ${done.code}: ${done.stderr.trim().slice(0, 200)}); the session derives its own`,
    );
  return parsePickupRoute(done.stdout, account.vendor, none);
}
