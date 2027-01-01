// Scope: what this host keeps of each publication: the exact commit and text
// it will publish, the owner's approval of them, and how it ended. A started
// publication never changes, so an approval can only mean what was shown.
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  PublicationPreview,
  WorkResultRequest,
} from "@jig/protocol/contract";
import { answerRoom } from "./answer-room.ts";
import type { ChangedFile } from "./git.ts";
import { person, PublicationProblem } from "./problem.ts";
import { digestOf, type Proposal, type PublicationClaim } from "./proposal.ts";
import type { PublisherSettings } from "./settings.ts";

/** One answer to a review thread, as it will be posted. */
export interface PreparedReply {
  readonly threadId: string;
  readonly threadRevision: number;
  readonly body: string;
  /** Hidden in the body. It finds the reply again after a crash. */
  readonly mark: string;
  readonly resolve: boolean;
}

/** What a repair round changes instead of opening a pull request. */
export interface PreparedRound {
  readonly protectionChanged?: true;
  readonly prNumber: number;
  readonly replies: readonly PreparedReply[];
  /** The second parent that the commit must have. */
  readonly merges?: string;
  /** The base commit the round was compared against. */
  readonly comparisonBaseSha?: string;
  /** The full first-parent comparison shown in a dashboard conflict preview. */
  readonly comparisonFiles?: readonly string[];
}

/** One write of a follow-up, as it will be made. */
export type TrackerWrite =
  | {
      readonly action: "create-followup";
      readonly title: string;
      readonly body: string;
      /** Hidden in the body. It finds the write again after a crash. */
      readonly mark: string;
      /** The issue exists already and only lacks its relation to the source
       * issue. When it is gone, nothing is filed in its place. */
      readonly relatesOnly?: true;
    }
  | {
      readonly action: "comment";
      readonly body: string;
      readonly mark: string;
      readonly operatorSteps?: true;
      /** On Linear, the left-over block in `body` that becomes a link to the
       * filed issue, or stays when filing is refused. The link is known
       * only after the issue is filed. */
      readonly filedLink?: {
        readonly block: string;
        readonly title: string;
      };
    }
  | {
      readonly action: "state-transition";
      readonly state: string;
      /** The issue stays open in `state`, because an operator step is owed.
       * The names are those of the tracker's other open states, which it
       * leaves. Absent when the issue closes. */
      readonly parks?: readonly string[];
      /** Workflow state labels to clear when closing a GitHub issue. */
      readonly clearLabels?: readonly string[];
      /** The issue was already closed by the forge; only clear leftover state
       * labels without patching state or re-closing if reopened. */
      readonly alreadyClosed?: true;
    };

export interface FollowupReceipt {
  readonly action: TrackerWrite["action"];
  /** The state that an issue was left open in. */
  readonly parkedIn?: string;
  readonly url?: string;
}

/** What the follow-up of a merge writes instead of opening a pull request. */
export interface PreparedFollowup {
  readonly prNumber: number;
  /** The number or tracker item ID of the issue whose change was merged. */
  readonly issue: string;
  /** Opening tracker work ID for non-GitHub trackers (e.g. Linear). */
  readonly issueWorkId?: string;
  readonly mergedAtMs: number;
  /** In this order. Closing the issue is the last. */
  readonly writes: readonly TrackerWrite[];
  readonly priorWrites?: readonly FollowupReceipt[];
  readonly issueUrl?: string;
  /** What was asked for and this host does not do, and what the agent could
   * not settle. */
  readonly leftOut: readonly string[];
}

/** What an agent left, so that a later process of this host can publish it. */
export interface KeptResult {
  readonly proposal: Proposal;
  /** Where the harness left the files the proposal names. */
  readonly files: string;
  readonly executionMeta?: NonNullable<
    WorkResultRequest["payload"]["executionMeta"]
  >;
  /** What the issue of a pickup said at the claim. */
  readonly description?: string;
}

export interface Prepared {
  readonly version: 1;
  /** Names the content below. An approval is given to this name. */
  readonly id: string;
  readonly workId: string;
  readonly attempt: number;
  readonly repo: string;
  readonly forge: PublisherSettings["forge"];
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly branch: string;
  readonly commit: string;
  /** Absent when a round only replies, and for a follow-up. The commit is then
   * the one it starts from. */
  readonly patchDigest?: string;
  readonly title: string;
  /** The text of the pull request. Of a conflict round it is what the agent
   * says of its work, for whoever approves it. */
  readonly body: string;
  /** Of a conflict round: what differs from Git's own merge. */
  readonly files: readonly ChangedFile[];
  readonly round?: PreparedRound;
  readonly followup?: PreparedFollowup;
  readonly preparedAtMs: number;
  /** Its files that the merge target's policy protects. The publication waits
   * for the owner's approval only when there is one. Without this list, as for
   * an older dispatcher or a round with no comparison base, it always waits. */
  readonly protectedFiles?: readonly string[];
  readonly preview?: PublicationPreview;
}

type Report = WorkResultRequest["payload"];

/** An attempt that ended with a question for a person. It published nothing.
 * What is told of the run is kept with it, so that every process of this host
 * reports it in the same words. */
export interface Asked
  extends Pick<Report, "executionMeta" | "usage" | "runEvidence"> {
  readonly state: "asked";
  readonly question: Extract<Report, { outcome: "asked" }>["question"];
}

export type Ended = (
  | {
      readonly state: "published";
      readonly pullRequest: number;
      /** What was approved and is not done, and why. */
      readonly undone?: string;
      /** What a follow-up asked for or owed and nobody wrote. */
      readonly leftOut?: readonly string[];
    }
  | { readonly state: "failed" | "person"; readonly reason: string }
  | { readonly state: "stopped"; readonly reason: string }
  | Asked
) & { readonly written?: readonly FollowupReceipt[] };

export interface EndedAt {
  readonly end: Ended;
  readonly endedAtMs: number;
}

/** What a publication waits for, so that its owner can see it. */
export interface Waiting {
  readonly for:
    | "approval"
    | "release"
    | "hub"
    | "forge"
    | "evidence"
    | "decision";
  readonly reason: string;
  readonly sinceMs: number;
}

const nameOf = (parts: readonly unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

const contentId = (content: Omit<Prepared, "id" | "version">) =>
  nameOf([
    content.workId,
    content.attempt,
    content.repo,
    content.forge.api,
    content.forge.git,
    content.baseBranch,
    content.baseSha,
    content.branch,
    content.commit,
    content.patchDigest,
    content.title,
    content.body,
    ...(content.round ? [content.round] : []),
    ...(content.followup ? [content.followup] : []),
    ...(content.protectedFiles ? [content.protectedFiles] : []),
  ]);

const has = <K extends string>(
  value: unknown,
  ...names: K[]
): value is Record<K, unknown> =>
  typeof value === "object" &&
  value !== null &&
  names.every((name) => name in value);

/** The name covers what is published, so no changed record keeps it. */
function isPrepared(value: unknown): value is Prepared {
  if (
    !has(value, "version", "id", "files", "forge") ||
    !has(value.forge, "api", "git") ||
    !Array.isArray(value.files) ||
    !value.files.every(
      (file: unknown) => has(file, "path") && typeof file.path === "string",
    )
  )
    return false;
  const prepared = value as unknown as Prepared;
  const { preview } = prepared;
  const paths =
    prepared.round?.comparisonFiles ??
    prepared.files.map(({ path }) => path).sort();
  return (
    prepared.version === 1 &&
    prepared.id === contentId(prepared) &&
    (preview === undefined ||
      (preview.commit === prepared.commit &&
        preview.title === prepared.title &&
        preview.body === prepared.body &&
        JSON.stringify(preview.files) === JSON.stringify(paths)))
  );
}

const isApproval = (
  value: unknown,
): value is { readonly id: string; readonly decision?: string } =>
  has(value, "id") &&
  typeof value.id === "string" &&
  (!has(value, "decision") || typeof value.decision === "string");

const isArtifact = (value: unknown) =>
  has(value, "artifactId", "kind", "relativePath", "digest", "sizeBytes") &&
  typeof value.artifactId === "string" &&
  typeof value.kind === "string" &&
  typeof value.relativePath === "string" &&
  typeof value.digest === "string" &&
  typeof value.sizeBytes === "number";

/** What the publisher reads of a kept proposal, so that a damaged one ends its
 * attempt and not every process that finds it. */
const isKept = (value: unknown): value is KeptResult =>
  has(value, "proposal", "files") &&
  typeof value.files === "string" &&
  has(value.proposal, "workId", "attempt", "summary", "artifacts") &&
  typeof value.proposal.workId === "string" &&
  typeof value.proposal.attempt === "number" &&
  typeof value.proposal.summary === "string" &&
  Array.isArray(value.proposal.artifacts) &&
  value.proposal.artifacts.every(isArtifact) &&
  (!has(value.proposal, "threadOutcomes") ||
    Array.isArray(value.proposal.threadOutcomes));

const isWaiting = (value: unknown): value is Waiting =>
  has(value, "for", "reason", "sinceMs");

const isFollowupReceipt = (value: unknown): value is FollowupReceipt =>
  has(value, "action") &&
  (value.action === "create-followup" ||
    value.action === "comment" ||
    value.action === "state-transition") &&
  (!has(value, "url") || typeof value.url === "string") &&
  (!has(value, "parkedIn") || typeof value.parkedIn === "string");

const isEnded = (value: unknown): value is EndedAt =>
  has(value, "end", "endedAtMs") &&
  has(value.end, "state") &&
  typeof value.endedAtMs === "number";

function syncDirectory(path: string) {
  const folder = openSync(path, "r");
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

/** Where a dispatcher with this state directory keeps its publications. */
export const publisherDirectory = (state: string) => join(state, "publisher");

/** The publisher's own copy of a repository. */
export const repositoryDirectory = (directory: string, repo: string) =>
  join(directory, "repositories", digestOf(repo).slice(-32));

export function openPublications(root: string) {
  const directory = join(root, "publications");

  function read<T>(
    folder: string,
    name: string,
    valid: (value: unknown) => value is T,
  ): T | undefined {
    const path = join(directory, folder, `${name}.json`);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // Cut short, so it is damaged as well.
    }
    if (!valid(value))
      throw person(
        "record-damaged",
        `This host's record of the publication is damaged at ${path}`,
      );
    return value;
  }

  function write(folder: string, name: string, value: object) {
    const place = join(directory, folder);
    mkdirSync(place, { recursive: true, mode: 0o700 });
    const next = join(place, `${name}.${process.pid}.next`);
    const file = openSync(next, "w", 0o600);
    try {
      writeFileSync(file, JSON.stringify(value));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(next, join(place, `${name}.json`));
    syncDirectory(place);
    syncDirectory(directory);
  }

  function open(folder: string) {
    const room = answerRoom(join(root, "answers", folder));
    return {
      folder: join(directory, folder),
      /** Take the room for the answer of an agent that is about to start. */
      expect: room.take,
      /** Write the answer into that room, `again` once more is known of it. */
      answer: (result: KeptResult, again: boolean) => room.write(result, again),
      answered(): KeptResult | undefined {
        const answer = room.read();
        return isKept(answer) ? answer : undefined;
      },
      discardUnfinishedAnswer: room.discardUnfinished,
      forget: room.clear,
      kept: () => read(folder, "kept", isKept),
      keep: ({ proposal, files, executionMeta }: KeptResult) =>
        write(folder, "kept", { proposal, files, executionMeta }),
      prepared: () => read(folder, "prepared", isPrepared),
      prepare(content: Omit<Prepared, "id" | "version">): Prepared {
        const prepared = { version: 1, id: contentId(content), ...content };
        write(folder, "prepared", prepared);
        return prepared as Prepared;
      },
      /** Whether the Hub has answered that it holds the proposal. */
      proposed: (id: string) => read(folder, "proposed", isApproval)?.id === id,
      /** Whether the Hub has answered that of any proposal of the attempt. */
      toldEarlier: () => read(folder, "proposed", isApproval) !== undefined,
      propose: (id: string) => write(folder, "proposed", { id }),
      approved(id: string) {
        const approval = read(folder, "approval", isApproval);
        return approval?.id === id && approval.decision === undefined;
      },
      dashboardApproval(id: string) {
        const approval = read(folder, "approval", isApproval);
        return approval?.id === id ? approval.decision : undefined;
      },
      approve: (id: string, approvedAtMs: number, decision?: string) =>
        write(folder, "approval", { id, approvedAtMs, decision }),
      waitsFor: () => read(folder, "waiting", isWaiting),
      wait: (waiting: Waiting) => write(folder, "waiting", waiting),
      goOn: () =>
        rmSync(join(directory, folder, "waiting.json"), { force: true }),
      followupReceipts: () =>
        [
          read(folder, "followup-create-followup", isFollowupReceipt),
          read(folder, "followup-comment", isFollowupReceipt),
          read(folder, "followup-state-transition", isFollowupReceipt),
        ].filter((receipt) => receipt !== undefined),
      recordFollowup: (receipt: FollowupReceipt) =>
        write(folder, `followup-${receipt.action}`, receipt),
      ended: () => read(folder, "ended", isEnded),
      end(end: Ended, endedAtMs: number): EndedAt {
        const ended = { end, endedAtMs };
        write(folder, "ended", ended);
        return ended;
      },
    };
  }

  function preparedForListing(publication: ReturnType<typeof open>) {
    const prepared = publication.prepared();
    if (prepared) return prepared;
    // The first write may have created the directory and its temporary file.
    // Once any final record exists, the preparation should also be readable.
    if (!readdirSync(publication.folder).some((file) => file.endsWith(".json")))
      return undefined;
    const finished = publication.prepared();
    if (finished) return finished;
    // An attempt can end with nothing to publish, as with a question, and the
    // result of a round or a follow-up is kept before it is prepared.
    if (publication.ended() || publication.kept()) return undefined;
    throw person(
      "record-missing",
      `This host's record of the publication is missing at ${join(publication.folder, "prepared.json")}`,
    );
  }

  return {
    of: (
      instanceId: string,
      { workId, attempt }: Pick<PublicationClaim, "workId" | "attempt">,
    ) => open(nameOf([instanceId, workId, attempt])),
    /** Read pending publications in order and report damaged entries by path. */
    waiting(report?: (message: string) => void) {
      let folders: string[];
      try {
        folders = readdirSync(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      return folders
        .flatMap((folder) => {
          const publication = open(folder);
          try {
            const prepared = preparedForListing(publication);
            if (!prepared || publication.ended()) return [];
            const approved = publication.approved(prepared.id);
            const waiting = publication.waitsFor();
            return [{ publication, prepared, approved, waiting }];
          } catch (error) {
            if (report === undefined) throw error;
            report(
              error instanceof PublicationProblem
                ? error.message
                : `This host could not read the publication at ${publication.folder}`,
            );
            return [];
          }
        })
        .sort((a, b) => a.prepared.preparedAtMs - b.prepared.preparedAtMs);
    },
  };
}

export type Publications = ReturnType<typeof openPublications>;
export type Publication = ReturnType<Publications["of"]>;
