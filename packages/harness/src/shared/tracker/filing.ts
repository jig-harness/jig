// Scope: one filing by `tracker create`, as the publication guard sees it: the
// request that creates the issue, once, and then the relations the draft named,
// each once and only from the issue just created. The guard lets these through
// in a repository that a hub manages (`local/filing.ts`) and nothing else. A
// filing belongs to the calls made inside `withFiling`, so nothing another part
// of the process sends at the same time is taken for it.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Publication } from "../../../../../plugin/shared/outbound/publication.ts";
import type { NewIssue } from "../../../../../plugin/shared/tracker/port.ts";

/** A relation of the new issue: what blocks it, or what it is related to. */
export interface FilingRelation {
  readonly type: "blocked_by" | "related";
  /** The other issue's key, as the tracker writes it. */
  readonly issue: string;
  /** The tracker's own ID of the other issue. */
  readonly id: string;
}

/** One request of a filing that the guard may let through. */
export interface FilingStep {
  readonly filing: Filing;
  /** The input of the request that creates the issue; none for a relation. */
  readonly input: Readonly<Record<string, unknown>> | undefined;
  /**
   * Uses the step up, before the request is sent, and says whether it was still
   * there: the same request is no part of the filing again, however it ends. A
   * write is never repeated on its own, since one without an answer may have
   * landed. Whoever wants to try again starts a new filing.
   */
  readonly take: () => boolean;
}

const MUTATIONS = {
  blocked_by: { name: "addBlockedBy", other: "blockingIssueId" },
  related: { name: "addRelatesTo", other: "relatedIssueId" },
} as const;

export class Filing {
  /** The repository the issue is filed in, `owner/name`. */
  readonly home: string;
  readonly draft: NewIssue;
  readonly relations: readonly FilingRelation[];
  /** Why the draft may not be filed where it was sent to, once the guard said so. */
  refusal: string | undefined;
  #sent = false;
  #created: string | undefined;
  readonly #left: Set<FilingRelation>;

  constructor(
    home: string,
    draft: NewIssue,
    relations: readonly FilingRelation[],
  ) {
    this.home = home;
    this.draft = draft;
    this.relations = relations;
    this.#left = new Set(relations);
  }

  /** Names the issue this filing created, whose relations may follow. */
  created(id: string): void {
    this.#created ??= id;
  }

  /** The step of this filing that `mutation` is, or nothing. */
  stepOf(mutation: Publication["mutation"]): FilingStep | undefined {
    if (mutation === undefined) return undefined;
    const { name, fields } = mutation;
    if (name === "createIssue")
      return this.#sent ||
        fields.title !== this.draft.title ||
        fields.body !== this.draft.description
        ? undefined
        : {
            filing: this,
            input: fields,
            take: () => {
              const isLeft = !this.#sent;
              this.#sent = true;
              return isLeft;
            },
          };
    const relation = [...this.#left].find(({ type, id }) => {
      const form = MUTATIONS[type];
      return (
        name === form.name &&
        Object.keys(fields).length === 2 &&
        fields.issueId === this.#created &&
        fields[form.other] === id
      );
    });
    return this.#created === undefined || relation === undefined
      ? undefined
      : {
          filing: this,
          input: undefined,
          take: () => this.#left.delete(relation),
        };
  }
}

const filings = new AsyncLocalStorage<Filing>();

const stepIn = (filing: Filing, mutation: Publication["mutation"]) =>
  filing.stepOf(mutation);

/** The step that `mutation` is of the filing the caller is part of, or nothing. */
export function filingStep(
  mutation: Publication["mutation"],
): FilingStep | undefined {
  const filing = filings.getStore();
  return filing === undefined ? undefined : stepIn(filing, mutation);
}

/** Runs `file` as the calls of `filing`. */
export const withFiling = <T>(
  filing: Filing,
  file: () => Promise<T>,
): Promise<T> => filings.run(filing, file);
