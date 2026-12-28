// Scope: shared Linear GraphQL response parsing, organization/team scope
// checks, deterministic record IDs, and mutation dispatch used by the Linear
// client and follow-up filing.
import { createHash } from "node:crypto";
import { ProgramFailed } from "../host/process.ts";
import { Unanswered } from "./problem.ts";

/** Deterministic UUID-shaped ID derived from a host mark or merge key. */
export function linearRecordId(value: string): string {
  const hex = createHash("sha256").update(value).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type LinearJson = Readonly<Record<string, unknown>>;

export interface LinearGraphqlAnswer {
  readonly status: number;
  readonly data?: LinearJson;
  readonly hasErrors: boolean;
}

export type LinearGraphql = (
  query: string,
  variables: Record<string, unknown>,
  limits?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
) => Promise<LinearGraphqlAnswer>;

export const linearObj = (value: unknown): LinearJson =>
  typeof value === "object" && value !== null ? (value as LinearJson) : {};

export const linearNodes = (value: unknown): readonly LinearJson[] => {
  const nodes = linearObj(value).nodes;
  return Array.isArray(nodes) ? nodes.map(linearObj) : [];
};

export const linearStr = (value: unknown): string =>
  typeof value === "string" ? value : "";

export function linearEpochMs(value: unknown): number {
  try {
    return Temporal.Instant.from(linearStr(value)).epochMilliseconds;
  } catch {
    throw new Unanswered("Linear did not report a valid timestamp");
  }
}

export function verifyLinearTeam(
  answer: LinearGraphqlAnswer,
  organizationId: string,
  teamId: string,
  what: string,
): { readonly team: LinearJson; readonly viewer: LinearJson } {
  if (answer.status !== 200 || answer.hasErrors || !answer.data)
    throw new ProgramFailed(
      `Linear refused to read ${what} (status ${answer.status})`,
    );
  if (linearStr(linearObj(answer.data.organization).id) !== organizationId)
    throw new ProgramFailed("The Linear token belongs to another organization");
  const team = linearObj(answer.data.team);
  if (linearStr(team.id) !== teamId)
    throw new ProgramFailed(
      `Linear team ${teamId} is not visible in organization ${organizationId}`,
    );
  return { team, viewer: linearObj(answer.data.viewer) };
}

export async function sendLinearMutation(
  graphql: LinearGraphql,
  query: string,
  variables: Record<string, unknown>,
  field:
    | "issueUpdate"
    | "commentCreate"
    | "issueCreate"
    | "issueRelationCreate",
  signal?: AbortSignal,
): Promise<{ readonly refused: number } | { readonly result: LinearJson }> {
  if (signal?.aborted)
    throw new ProgramFailed("Stopped before the Linear write");
  // A stop waits for the answer: a write cut off under way may have happened,
  // and only a person could settle it.
  const answer = await graphql(query, variables);
  if (answer.status >= 400 && answer.status < 500 && answer.status !== 408)
    return { refused: answer.status };
  if (answer.status !== 200 || answer.hasErrors || !answer.data)
    throw new Unanswered(
      `Linear mutation answer was ambiguous (status ${answer.status})`,
    );
  const result = linearObj(answer.data[field]);
  if (result.success === false) return { refused: 400 };
  if (result.success !== true)
    throw new Unanswered("Linear mutation did not confirm success");
  return { result };
}
