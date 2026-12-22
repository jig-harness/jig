/**
 * Which Linear credential each GraphQL operation is sent with, where a host
 * configures a Linear application beside the personal key
 * (`linear-routed-transport.ts`).
 *
 * `application`: a read the line makes for its own bookkeeping (queues and
 * pools, the assigned lane, assignment and state history, relations,
 * parents and children, comments, labels, states and fields), sent on the
 * application's client-credentials token, which has a rate limit of its
 * own. `personal`: everything that acts for a person or depends on whose
 * credential asks: every mutation, the `viewer` read, the reads that verify
 * a claim's own write, a person looked up by name, and a person's standing
 * in the team asked on its own (`TrackerTeamMember`).
 *
 * Assignment and state history select the standing in the configured team
 * of the person who made each change (`actor { guest teams(...) }`), and
 * `assignerReads` judges an assigner by it, on the application token. That
 * is sound because the configured team is read on the application only
 * when the application can see it, and its membership then reads the same
 * on either credential.
 *
 * Every operation the adapter sends is named here, so a new one must choose
 * (`linear-credential-routes.test.ts` scans the adapter's documents). At run
 * time, a mutation, an anonymous document or a name not listed goes on the
 * personal key.
 */

import { isMutation } from "./linear-transport.ts";

export type LinearCredentialRoute = "application" | "personal";

/** The application's probe of whether it can see a team: an application read. */
export const TEAM_VISIBLE_OPERATION = "LinearAppTeamVisible";

/** Every Linear operation the adapter sends, and the credential it goes on. */
export const LINEAR_CREDENTIAL_ROUTES: Readonly<
  Record<string, LinearCredentialRoute>
> = {
  // Issue, queue and pool reads.
  TrackerIssue: "application",
  TrackerIssueId: "application",
  TrackerIssueArchiveStatus: "application",
  TrackerChildren: "application",
  TrackerIssuesByNumber: "application",
  TrackerIssuesByFilter: "application",
  TrackerActivity: "application",
  TrackerLedger: "application",
  TrackerLedgerResources: "application",
  TrackerLabelled: "application",
  TrackerSearch: "application",
  TrackerQueue: "application",
  TrackerQueueByKey: "application",
  TrackerNativeQueue: "application",
  TrackerPoolIssues: "application",
  TrackerEpicOutlines: "application",
  TrackerChanges: "application",
  TrackerChangeProbe: "application",
  TrackerDependencyState: "application",
  TrackerPool: "application",
  TrackerOpenChildren: "application",
  TrackerPoolIssue: "application",
  TrackerUnassignedCount: "application",
  // History, relations and comments.
  TrackerAssignmentHistory: "application",
  TrackerStateHistory: "application",
  TrackerRelations: "application",
  TrackerInverseRelations: "application",
  TrackerComments: "application",
  TrackerCommentSearch: "application",
  TrackerAttachments: "application",
  // Labels, states, fields and the team.
  TrackerTeam: "application",
  TrackerStates: "application",
  TrackerLabels: "application",
  TrackerProject: "application",
  TrackerEstimates: "application",
  [TEAM_VISIBLE_OPERATION]: "application",
  // Whose credential asks: the user the key acts as.
  TrackerViewer: "personal",
  // A claim's own verification of its assignment write, on the credential that wrote it.
  TrackerAssignee: "personal",
  TrackerAssigneeHistory: "personal",
  TrackerAssignees: "personal",
  TrackerTeams: "personal",
  // A person named for an assignment, and a person's standing in the team asked on its own.
  TrackerUsers: "personal",
  TrackerTeamMember: "personal",
  // Writes.
  TrackerUpdate: "personal",
  TrackerComment: "personal",
  TrackerCreate: "personal",
  TrackerAssign: "personal",
  TrackerDeleteComment: "personal",
  TrackerRelate: "personal",
  TrackerUnrelate: "personal",
  TrackerFileUpload: "personal",
  TrackerAttachmentCreate: "personal",
  TrackerAttachmentDelete: "personal",
};

/** A document's operation name, or `null` for an anonymous one. */
export function documentOperation(query: string): string | null {
  const named = /^\s*(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/m.exec(
    query.replace(/^\s*#.*$/gm, ""),
  );
  return named?.[1] ?? null;
}

/**
 * The credential `query` goes on: `application` only for a read the map
 * names so; a mutation, an anonymous document or an unlisted name is
 * `personal`.
 */
export function credentialRoute(query: string): LinearCredentialRoute {
  if (isMutation(query)) return "personal";
  const name = documentOperation(query);
  if (name === null || !Object.hasOwn(LINEAR_CREDENTIAL_ROUTES, name))
    return "personal";
  return LINEAR_CREDENTIAL_ROUTES[name] ?? "personal";
}
