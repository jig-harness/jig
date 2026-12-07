/** Read protection using the host account that can see bypass actors. This port cannot write. */
import { ghRepoEnvFor } from "../../shared/gh-repo-env.ts";
import { isRecord } from "../../shared/guards.ts";
import { ok } from "../../shared/outcome.ts";
import { splitHeaders } from "../../shared/outbound/github-answer.ts";
import type { Called } from "../../shared/outbound/github-fetch.ts";
import {
  ghResponseStatus,
  ghRunFailure,
} from "../../shared/outbound/github.ts";
import { currentMs } from "../../shared/time.ts";
import { ghCall } from "../../skills/drive-pr/scripts/lib/proc.ts";
import { asUnread, refused, unreadable } from "./merge-transport-app.ts";
import { ended, secondsLeft, type TickBound } from "./sources/bounded.ts";
import type { RepoTarget } from "./types.ts";

type ProtectionRead = (path: string) => Promise<Called<unknown>>;
const PAGE_SIZE = 100;

export function protectionReader(
  repo: RepoTarget,
  bound: TickBound,
  call: typeof ghCall = ghCall,
): ProtectionRead {
  return async (path) => {
    if (ended(bound))
      return refused(
        "unreachable",
        "the deadline passed before protection could be verified",
      );
    const began = currentMs();
    const timeoutSec = secondsLeft(bound);
    const answer = await call(
      ["api", "--method", "GET", "--hostname", "github.com", "--include", path],
      {
        stderr: "pipe",
        env: ghRepoEnvFor(repo.slug),
        cwd: repo.path,
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
      },
    );
    if (path.endsWith("/protection") && ghResponseStatus(answer) === 404)
      return ok(null);
    const failure = ghRunFailure(answer, currentMs() - began);
    if (failure !== null) return { ok: false, failure };
    try {
      return ok(JSON.parse(splitHeaders(answer.stdout).body));
    } catch {
      return unreadable(
        "GitHub returned unreadable JSON for the repository's merge protection",
      );
    }
  };
}

const list = (value: unknown): value is Record<string, unknown>[] =>
  Array.isArray(value) && value.length < PAGE_SIZE && value.every(isRecord);

function validId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function classicProtection(value: unknown, login: string): Called<void> {
  if (value === null) return ok(undefined);
  if (!isRecord(value))
    return unreadable("GitHub returned unreadable classic branch protection");
  const review = value.required_pull_request_reviews;
  if (review === undefined || review === null) return ok(undefined);
  if (!isRecord(review))
    return unreadable(
      "GitHub returned unreadable classic pull-request review rules",
    );
  const bypass = review.bypass_pull_request_allowances;
  if (bypass === undefined || bypass === null) return ok(undefined);
  if (
    !isRecord(bypass) ||
    !Array.isArray(bypass.apps) ||
    !bypass.apps.every((app) => isRecord(app) && typeof app.slug === "string")
  )
    return unreadable(
      "classic pull-request App bypasses could not be verified",
    );
  if (
    bypass.apps.some(
      (app) => `${String(app.slug).toLowerCase()}[bot]` === login,
    )
  )
    return refused(
      "unauthorized",
      "classic branch protection lets the configured merge App bypass pull requests",
    );
  return ok(undefined);
}

function bypassActors(value: unknown, id: number, appId: number): Called<void> {
  if (
    !isRecord(value) ||
    value.id !== id ||
    !Array.isArray(value.bypass_actors) ||
    !value.bypass_actors.every(
      (actor) =>
        isRecord(actor) &&
        typeof actor.actor_type === "string" &&
        (actor.actor_type !== "Integration" || validId(actor.actor_id)),
    )
  )
    return unreadable(
      `the bypass actors of ruleset ${id} could not be verified`,
      "unauthorized",
    );
  if (
    value.bypass_actors.some(
      (actor) => actor.actor_type === "Integration" && actor.actor_id === appId,
    )
  )
    return refused(
      "unauthorized",
      `ruleset ${id} names the configured merge App as a bypass actor`,
    );
  return ok(undefined);
}

function activeRulesetIds(value: unknown): Called<Set<number>> {
  const incomplete = unreadable(
    "GitHub did not return the full list of active rules for the base",
  );
  if (!list(value)) return incomplete;
  const ids = new Set<number>();
  for (const rule of value) {
    if (typeof rule.type !== "string" || !validId(rule.ruleset_id))
      return incomplete;
    ids.add(rule.ruleset_id);
  }
  if (value.some((rule) => rule.type === "merge_queue"))
    return refused("invalid", "the default branch requires a merge queue");
  return ok(ids);
}

function visibleRulesetIds(value: unknown): Called<Set<number>> {
  const incomplete = unreadable(
    "GitHub did not return the full list of repository and inherited rulesets",
  );
  if (!list(value)) return incomplete;
  const ids = new Set<number>();
  for (const set of value) {
    if (!validId(set.id)) return incomplete;
    ids.add(set.id);
  }
  return ok(ids);
}

/** Refuse unknown coverage, an App bypass, or a base that requires a merge queue. */
export async function verifyProtection(
  repo: RepoTarget,
  appId: number,
  appLogin: string,
  send: ProtectionRead,
): Promise<Called<void>> {
  // A protection endpoint that does not answer leaves the check unread, whatever the class.
  const read: ProtectionRead = async (at) => {
    const answer = await send(at);
    return answer.ok ? answer : asUnread(answer.failure);
  };
  const path = `repos/${repo.slug}`;
  const branch = encodeURIComponent(repo.defaultBranch);
  const classic = await read(`${path}/branches/${branch}/protection`);
  if (!classic.ok) return classic;
  const classicResult = classicProtection(classic.value, appLogin);
  if (!classicResult.ok) return classicResult;
  const rules = await read(
    `${path}/rules/branches/${branch}?per_page=${PAGE_SIZE}`,
  );
  if (!rules.ok) return rules;
  const active = activeRulesetIds(rules.value);
  if (!active.ok) return active;

  const rulesets = await read(
    `${path}/rulesets?includes_parents=true&per_page=${PAGE_SIZE}`,
  );
  if (!rulesets.ok) return rulesets;
  const visible = visibleRulesetIds(rulesets.value);
  if (!visible.ok) return visible;
  if ([...active.value].some((id) => !visible.value.has(id)))
    return unreadable(
      "an active rule names a ruleset outside the visible listing",
    );

  for (const id of active.value) {
    const ruleset = await read(`${path}/rulesets/${id}`);
    if (!ruleset.ok) return ruleset;
    const verified = bypassActors(ruleset.value, id, appId);
    if (!verified.ok) return verified;
  }
  return ok(undefined);
}
