// Scope: which Hub a pull request says it was opened by.
import { hubOfPull } from "@jig/protocol/hub-mark";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { object } from "../server/wire.ts";
import { instantMs, type Json, stableId } from "./values.ts";

type Repository = Extract<SourceSubject, { readonly kind: "repository" }>;

export interface HubMark {
  readonly subject: SourceSubject;
  readonly instanceId: string;
  readonly openedAtMs: number;
}

/** The mark of a pull request from a branch of the repository itself. A fork's
 * branch shows only what a stranger wrote. */
export function hubMarkOf(
  subject: Repository,
  pull: Json,
): HubMark | undefined {
  const instanceId = hubOfPull(pull.headRefName, pull.body);
  const openedAtMs = instantMs(pull.createdAt);
  return instanceId !== undefined &&
    openedAtMs !== undefined &&
    stableId(object(pull.headRepository)?.databaseId) === subject.repoId
    ? { subject, instanceId, openedAtMs }
    : undefined;
}
