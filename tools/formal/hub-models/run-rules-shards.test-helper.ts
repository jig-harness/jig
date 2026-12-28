import { Defect } from "../../../plugin/shared/outcome.ts";
import type { HubModelIndex, Rule } from "./index-types.ts";

export type RuleShardSpec =
  | {
      readonly file: string;
      readonly kind: "range";
      readonly from: number;
      readonly to: number;
    }
  | {
      readonly file: string;
      readonly kind: "part";
      readonly ruleIndex: number;
      readonly part: number;
      readonly parts: number;
      readonly includeTail: boolean;
    };

/** Shards of the real-Java bounded Hub model rules tests. Every file matches
    the `tools/formal/hub-models/run` prefix so `formal proofs (linux)` runs
    all of them automatically without workflow changes. Each `run-rules-*.test.ts`
    binds to its row here by its own file name, and the single `includeTail: true`
    row (`run-rules-6.test.ts`) carries the open-ended tail for future rules. */
export const RULE_SHARDS: readonly RuleShardSpec[] = [
  { file: "run-rules-1.test.ts", kind: "range", from: 0, to: 3 },
  { file: "run-rules-2.test.ts", kind: "range", from: 3, to: 4 },
  { file: "run-rules-2b.test.ts", kind: "range", from: 4, to: 6 },
  { file: "run-rules-3.test.ts", kind: "range", from: 6, to: 9 },
  {
    file: "run-rules-4.test.ts",
    kind: "part",
    ruleIndex: 9,
    part: 0,
    parts: 3,
    includeTail: false,
  },
  {
    file: "run-rules-5.test.ts",
    kind: "part",
    ruleIndex: 9,
    part: 1,
    parts: 3,
    includeTail: false,
  },
  {
    file: "run-rules-6.test.ts",
    kind: "part",
    ruleIndex: 9,
    part: 2,
    parts: 3,
    includeTail: true,
  },
];

/** Look up the unique shard declaration bound to a `run-rules-*.test.ts` file
    name. Fails when the file is undeclared or declared more than once. */
export function shardForFile(
  file: string,
  shards: readonly RuleShardSpec[] = RULE_SHARDS,
): RuleShardSpec {
  const [match, extra] = shards.filter((s) => s.file === file);
  if (match === undefined) {
    throw new Defect(`no RULE_SHARDS entry for ${file}`);
  }
  if (extra !== undefined) {
    throw new Defect(`duplicate RULE_SHARDS entry for ${file}`);
  }
  return match;
}

function takePart<T>(items: readonly T[], part: number, parts: number): T[] {
  return items.filter((_, index) => index % parts === part);
}

/** Partition one rule's safety properties and seeded faults across `parts`
    shards so a large rule stays well below the single-file time cap without
    changing the model, index, or runner tool code. */
function sliceRuleForPart(rule: Rule, part: number, parts: number): Rule {
  if (
    !Number.isInteger(parts) ||
    parts < 1 ||
    !Number.isInteger(part) ||
    part < 0 ||
    part >= parts
  ) {
    throw new Defect(`invalid rule shard ${part}/${parts}`);
  }
  return {
    ...rule,
    safety: takePart(rule.safety, part, parts),
    faults: takePart(rule.faults, part, parts),
  };
}

/** Build the in-memory index and rule list for one shard spec. */
export function shardSelection(
  index: HubModelIndex,
  spec: RuleShardSpec,
): { readonly index: HubModelIndex; readonly ids: readonly string[] } {
  if (spec.kind === "range") {
    return {
      index,
      ids: index.rules.slice(spec.from, spec.to).map((r) => r.id),
    };
  }
  const target = index.rules[spec.ruleIndex];
  if (target === undefined) return { index, ids: [] };
  const sliced = sliceRuleForPart(target, spec.part, spec.parts);
  const rules = index.rules.map((r, i) => (i === spec.ruleIndex ? sliced : r));
  const tailIds = spec.includeTail
    ? index.rules.slice(spec.ruleIndex + 1).map((r) => r.id)
    : [];
  return {
    index: { ...index, rules },
    ids: [target.id, ...tailIds],
  };
}
