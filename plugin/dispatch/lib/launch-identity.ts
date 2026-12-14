import { isMapping } from "../../shared/config-layers.ts";

/** One record's row as the table holds it. */
export interface LaunchRow {
  id: string;
  repo: string;
  action: string;
  pr: number | null;
  item: string | null;
  created_at: string;
  record: string;
  claim: string | null;
  exit: string | null;
  result: string | null;
  result_next?: string | null;
  /** A pickup that waits on a tracker's rate limit: when it may start again. */
  result_until?: string | null;
  /** What a `waits` result waits for, as JSON (`wait-for.ts`). */
  result_wait?: string | null;
  refusal?: string | null;
  /** A pass's framed decision, kept beside its `failed` result, which reads as `parked` (`framed-result.ts`). */
  result_decision?: string | null;
  report?: string | null;
  sessions?: string | null;
}

/** Whether the record still names the target stored in its indexed columns. */
export type LaunchIdentityRow = Pick<
  LaunchRow,
  "id" | "repo" | "action" | "pr" | "item" | "created_at"
>;
export function matchesLaunchIdentity(
  row: LaunchIdentityRow,
  value: unknown,
): boolean {
  return (
    isMapping(value) &&
    value.id === row.id &&
    value.repo === row.repo &&
    value.action === row.action &&
    (value.pr ?? null) === row.pr &&
    (value.item ?? null) === row.item &&
    value.createdAt === row.created_at
  );
}
