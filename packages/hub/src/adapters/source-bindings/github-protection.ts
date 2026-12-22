// Scope: whether GitHub's rulesets keep the registry branch append-only. A
// rule counts only when it comes from an active ruleset that nobody may
// bypass. GitHub shows who may bypass a ruleset only to a credential that
// may also edit it, which a reader of the registry should not have, so for
// any other credential the operator's attestation stands in: what a person
// saw, for the ruleset as it was last edited. That rests on GitHub giving a
// ruleset another `updated_at` whenever its bypass list changes. The live
// registry trace records one such change.
import {
  type BranchProtection,
  RegistryOperationError,
} from "../../core/source-bindings/git-ref-store.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import type { RegistryCalls } from "./github-calls.ts";
import { IDENTITY } from "./github-documents.ts";
import {
  instantMs,
  type RulesetAttestation,
} from "./registry-configuration.ts";

/** Whether a ruleset holds for everyone, or why that cannot be told. */
type Verdict = boolean | { unproven: string };

/** A rule in force on the branch: its type, and the ruleset it comes from. */
interface Rule {
  type: string;
  rulesetId: number;
}

function ruleOf(value: unknown): Rule {
  const rule = fieldsOf(value);
  if (typeof rule?.type !== "string" || !Number.isSafeInteger(rule.ruleset_id))
    throw new RegistryOperationError(
      "the branch's rules hold an entry with no type or ruleset",
    );
  return { type: rule.type, rulesetId: rule.ruleset_id as number };
}

/** Whether the operator's attestation shows that nobody may bypass `ruleset`, whose bypass list GitHub hides. */
function attested(
  ruleset: Fields,
  id: number,
  attestations: readonly RulesetAttestation[],
): Verdict {
  const attestation = attestations.find((entry) => entry.id === id);
  if (attestation === undefined)
    return {
      unproven: `ruleset ${id} does not show this credential who may bypass it, and the configuration holds no attestation for it: record its id and updated_at after reading, with a credential that may edit it, that its bypass list is empty`,
    };
  const updatedAt = instantMs(ruleset.updated_at);
  // Each caller reads the same time in another offset.
  return updatedAt !== null && updatedAt === instantMs(attestation.updatedAt)
    ? true
    : {
        unproven: `ruleset ${id} was edited at ${String(ruleset.updated_at)}, after the attestation of ${attestation.updatedAt}: check its bypass list again and record the new time`,
      };
}

function verdictOn(
  ruleset: Fields,
  id: number,
  attestations: readonly RulesetAttestation[],
): Verdict {
  const { enforcement, bypass_actors: actors } = ruleset;
  if (ruleset.id !== id || typeof enforcement !== "string")
    throw new RegistryOperationError(`ruleset ${id} was not given as asked`);
  if (enforcement !== "active") return false;
  // A credential that may bypass the ruleset is proof that somebody may.
  // Only that counts: "never", or no such field, says nothing of others.
  if ((ruleset.current_user_can_bypass ?? "never") !== "never") return false;
  if (actors === undefined) return attested(ruleset, id, attestations);
  if (!Array.isArray(actors))
    throw new RegistryOperationError(`ruleset ${id} has no list of actors`);
  return actors.length === 0;
}

/** Whether one ruleset that blocks the operation holds for everyone; an error when none does and one cannot be told. */
function blocked(verdicts: readonly Verdict[]): boolean {
  if (verdicts.includes(true)) return true;
  for (const verdict of verdicts)
    if (typeof verdict === "object")
      throw new RegistryOperationError(verdict.unproven);
  return false;
}

/** A ruleset as one request gave it. */
interface Reading {
  verdict: Verdict;
  types: ReadonlySet<unknown>;
  updatedAt: unknown;
}

async function readRulesets(
  calls: RegistryCalls,
  rules: readonly Rule[],
  attestations: readonly RulesetAttestation[],
): Promise<ReadonlyMap<number, Reading>> {
  const ids = [...new Set(rules.map(({ rulesetId }) => rulesetId))];
  const readings = ids.map(async (id): Promise<[number, Reading]> => {
    const detail = await calls.read(`rulesets/${id}`);
    const listed = Array.isArray(detail.rules) ? detail.rules : [];
    return [
      id,
      {
        verdict: verdictOn(detail, id, attestations),
        types: new Set(listed.map((rule) => fieldsOf(rule)?.type)),
        updatedAt: detail.updated_at,
      },
    ];
  });
  return new Map(await Promise.all(readings));
}

export async function readProtection(
  calls: RegistryCalls,
  branch: string,
  attestations: readonly RulesetAttestation[],
): Promise<BranchProtection> {
  const path = `rules/branches/${encodeURIComponent(branch)}?per_page=100`;
  const [listed] = await Promise.all([
    calls.list(path),
    // The rules are read by the repository's name; this proves which it is.
    calls.repository(IDENTITY),
  ]);
  const rules = listed
    .map(ruleOf)
    .filter(({ type }) => type === "non_fast_forward" || type === "deletion");
  const before = await readRulesets(calls, rules, attestations);
  const candidates = rules.filter(({ rulesetId, type }) => {
    const reading = before.get(rulesetId);
    return reading?.types.has(type) && reading.verdict !== false;
  });
  // No single request says both which rules are on the branch and who may
  // bypass them. A ruleset that reads the same, its last edit included, on
  // both sides of a list of the branch's rules was so when they were listed.
  const current = candidates.length ? (await calls.list(path)).map(ruleOf) : [];
  const after = await readRulesets(calls, candidates, attestations);
  const verdictsFor = (type: string) =>
    candidates
      .filter(
        (rule) =>
          rule.type === type &&
          current.some(
            (entry) =>
              entry.type === type && entry.rulesetId === rule.rulesetId,
          ),
      )
      .map(({ rulesetId }): Verdict => {
        const reading = after.get(rulesetId);
        return reading?.types.has(type) &&
          reading.updatedAt === before.get(rulesetId)?.updatedAt
          ? reading.verdict
          : false;
      });
  return {
    nonFastForwardBlocked: blocked(verdictsFor("non_fast_forward")),
    deletionBlocked: blocked(verdictsFor("deletion")),
  };
}
