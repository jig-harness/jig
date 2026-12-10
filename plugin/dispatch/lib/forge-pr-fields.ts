/** Optional pull-request listing fields parsed from raw forge JSON. */
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

const unreadable = (reason: string) => failed("unreadable", reason);

/** One issue a pull request closes, as a forge listing reports it. */
export interface ClosingIssueReference {
  number: number;
  repository: string;
}

export type PullState = "OPEN" | "CLOSED" | "MERGED";

/** State and labels read together before a rearm request changes a pull request. */
export interface PullStateLabels {
  state: PullState;
  labels: string[];
  head?: string;
  mergeable?: string;
  baseRef?: string;
}

/** Optional fields from the same pull-request state read. */
export function pullStateFields(
  value: Record<string, unknown>,
): Pick<PullStateLabels, "head" | "mergeable" | "baseRef"> {
  const head = value.headRefOid;
  const mergeable = value.mergeable;
  const baseRef = value.baseRefName;
  return {
    ...(typeof head === "string" ? { head } : {}),
    ...(typeof mergeable === "string" ? { mergeable } : {}),
    ...(typeof baseRef === "string" ? { baseRef } : {}),
  };
}

/** A non-empty string field, or `null` when absent or empty. */
function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A pull request's author as the listing gives it (`{ login, is_bot }`); nothing when it does not read. */
export function authorOf(value: unknown): {
  author?: { login: string; bot: boolean };
} {
  if (!isRecord(value)) return {};
  const login = nonEmptyText(value.login);
  if (login === null) return {};
  return { author: { login, bot: value.is_bot === true } };
}

/** A pull request's assignee logins as the listing gives them (`[{ login }]`); nothing when absent or unreadable. */
export function assigneeLogins(value: unknown): { assignees?: string[] } {
  if (!Array.isArray(value)) return {};
  const logins: string[] = [];
  for (const entry of value) {
    const login = isRecord(entry) ? nonEmptyText(entry.login) : null;
    if (login === null) return {};
    logins.push(login);
  }
  return { assignees: logins };
}

/** A pull request's label names, or why they do not read. */
export function labelNames(
  value: unknown,
  what: string,
): Outcome<string[], "unreadable"> {
  if (
    !Array.isArray(value) ||
    value.some((l) => !isRecord(l) || typeof l.name !== "string")
  )
    return unreadable(`${what}'s labels are unreadable`);
  return ok(value.map((l) => (l as { name: string }).name));
}

/** A pull request's closing reference repository slug as the forge listing gives it. */
function closingReferenceRepository(reference: unknown): string | null {
  if (!isRecord(reference) || !isRecord(reference.repository)) return null;
  const repository = reference.repository;
  const full = nonEmptyText(repository.nameWithOwner);
  if (full !== null) return full;
  const name = nonEmptyText(repository.name);
  const owner = isRecord(repository.owner)
    ? nonEmptyText(repository.owner.login)
    : null;
  if (name === null || owner === null) return null;
  return `${owner}/${name}`;
}

/** A pull request's closing references as the forge listing gives them. */
export function closingReferences(
  value: unknown,
  what: string,
): Outcome<ClosingIssueReference[], "unreadable"> {
  if (!Array.isArray(value))
    return unreadable(`${what}'s closing references are unreadable`);
  const references: ClosingIssueReference[] = [];
  for (const reference of value) {
    const slug = closingReferenceRepository(reference);
    if (
      !isRecord(reference) ||
      typeof reference.number !== "number" ||
      slug === null
    )
      return unreadable(`${what}'s closing references are unreadable`);
    references.push({ number: reference.number, repository: slug });
  }
  return ok(references);
}
