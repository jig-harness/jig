// Scope: one repository of the fake GitHub: content-addressed trees and
// commits, branches that move only as GitHub lets them (a true
// compare-and-swap, fast-forwards unless forced, the rules in force on the
// branch), and the rulesets those rules come from.
import { createHash } from "node:crypto";
import { Defect } from "../../../plugin/shared/outcome.ts";

/** What a credential may do on the repository; `none` cannot see it. */
export type Role = "none" | "read" | "write" | "admin";

export interface FakeFile {
  mode: string;
  text: string;
  binary?: boolean;
  truncated?: boolean;
  /** A commit of another repository, which this one does not hold. */
  submodule?: boolean;
}

export interface FakeCommit {
  oid: string;
  tree: string;
  parents: readonly string[];
}

export interface BypassActor {
  actor_id: number | null;
  actor_type: string;
  bypass_mode: string;
}

/** What a caller writes of a ruleset. */
export interface RulesetDefinition {
  name: string;
  target: string;
  enforcement: string;
  bypass_actors: BypassActor[];
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  rules: { type: string }[];
}

export interface FakeRuleset extends RulesetDefinition {
  id: number;
  sourceType: "Repository" | "Organization";
  updatedAtMs: number;
}

/** Why GitHub refused to move a ref; a lost compare-and-swap has no type. */
export interface RefRefusal {
  type?: string;
  message: string;
}

export const NO_OBJECT = "0".repeat(40);

/** The built-in repository role with admin rights, as a ruleset names it. */
const ADMIN_ROLE_ID = 5;

const sha1 = (value: unknown): string =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex");

export const blobOid = (file: FakeFile): string => sha1(["blob", file]);

export class FakeRepository {
  readonly id: number;
  readonly nodeId: string;
  readonly owner: { login: string; id: number; type: "Organization" | "User" };
  name: string;
  /** Names the repository had before: GitHub still redirects from them. */
  readonly formerNames: string[] = [];
  /** Transfers the forge recorded for the repository, from the oldest one. */
  readonly transfers: unknown[] = [];
  defaultBranch = "main";
  readonly refs = new Map<string, string>();
  readonly rulesets: FakeRuleset[] = [];
  readonly #commits = new Map<string, FakeCommit>();
  readonly #trees = new Map<string, ReadonlyMap<string, FakeFile>>();
  readonly #blobs = new Map<string, FakeFile>();
  #edits = 0;

  constructor(options: {
    id: number;
    name: string;
    owner: { login: string; id: number; type?: "Organization" | "User" };
  }) {
    this.id = options.id;
    this.nodeId = `R_${options.id}`;
    this.name = options.name;
    this.owner = { type: "Organization", ...options.owner };
  }

  commit(oid: string): FakeCommit | undefined {
    return this.#commits.get(oid);
  }

  tree(oid: string): ReadonlyMap<string, FakeFile> | undefined {
    return this.#trees.get(oid);
  }

  addTree(files: ReadonlyMap<string, FakeFile>): string {
    const oid = sha1(["tree", [...files].sort(([a], [b]) => (a < b ? -1 : 1))]);
    this.#trees.set(oid, files);
    for (const file of files.values()) this.#blobs.set(blobOid(file), file);
    return oid;
  }

  blob(oid: string): FakeFile | undefined {
    return this.#blobs.get(oid);
  }

  addCommit(input: {
    tree: string;
    parents: readonly string[];
    message: string;
    signature: unknown;
  }): string {
    const oid = sha1(["commit", input]);
    this.#commits.set(oid, {
      oid,
      tree: input.tree,
      parents: [...input.parents],
    });
    return oid;
  }

  /** Every commit reachable from `oid`, it first, each before its parents along the first-parent chain. */
  history(oid: string): FakeCommit[] {
    const found = new Map<string, FakeCommit>();
    const waiting = [oid];
    for (let at = waiting.shift(); at !== undefined; at = waiting.shift()) {
      const commit = this.#commits.get(at);
      if (commit === undefined || found.has(at)) continue;
      found.set(at, commit);
      waiting.push(...commit.parents);
    }
    return [...found.values()];
  }

  /** Whether commit `oid` adds, changes or removes what its first parent holds at `path` or below it, a submodule included. */
  changed(oid: string, path: string): boolean {
    const at = (commit: FakeCommit | undefined) =>
      JSON.stringify(
        [...(this.tree(commit?.tree ?? "") ?? [])].filter(
          ([name]) => name === path || name.startsWith(`${path}/`),
        ),
      );
    const commit = this.commit(oid);
    return at(commit) !== at(this.commit(commit?.parents[0] ?? ""));
  }

  addRuleset(
    definition: Partial<RulesetDefinition> = {},
    sourceType: FakeRuleset["sourceType"] = "Repository",
  ): FakeRuleset {
    const ruleset: FakeRuleset = {
      name: "registry",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: {
        ref_name: {
          include: [`refs/heads/${this.defaultBranch}`],
          exclude: [],
        },
      },
      rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
      ...definition,
      id: 70 + this.rulesets.length,
      sourceType,
      updatedAtMs: this.#editTime(),
    };
    this.rulesets.push(ruleset);
    return ruleset;
  }

  editRuleset(id: number, change: Partial<RulesetDefinition>): FakeRuleset {
    const ruleset = this.rulesets.find((candidate) => candidate.id === id);
    if (ruleset === undefined) throw new Defect(`no ruleset ${id} to edit`);
    Object.assign(ruleset, change, { updatedAtMs: this.#editTime() });
    return ruleset;
  }

  /** The rules GitHub lists for a ref, whether it exists or not: those of every active ruleset that targets it. */
  rulesFor(ref: string): { type: string; ruleset: FakeRuleset }[] {
    return this.rulesets
      .filter(
        (ruleset) =>
          ruleset.target === "branch" &&
          ruleset.enforcement === "active" &&
          this.#targets(ruleset, ref),
      )
      .flatMap((ruleset) =>
        ruleset.rules.map(({ type }) => ({ type, ruleset })),
      );
  }

  /** Whether a caller of `role` passes every rule of `ruleset`. */
  mayBypass(ruleset: FakeRuleset, role: Role): boolean {
    return (
      role === "admin" &&
      ruleset.bypass_actors.some(
        (actor) =>
          actor.actor_type === "RepositoryRole" &&
          actor.actor_id === ADMIN_ROLE_ID,
      )
    );
  }

  /**
   * Points `ref` at `after` (`NO_OBJECT` deletes it), or says why not. With
   * `before`, only while the ref still points there (`NO_OBJECT`: while it
   * is absent).
   */
  moveRef(
    ref: string,
    after: string,
    options: { before?: string; force: boolean; role: Role },
  ): RefRefusal | null {
    const current = this.refs.get(ref) ?? NO_OBJECT;
    if (options.before !== undefined && options.before !== current)
      return {
        message:
          "Something went wrong while executing your query. Please include this request's id when reporting this issue.",
      };
    if (after !== NO_OBJECT && this.commit(after) === undefined)
      return { type: "UNPROCESSABLE", message: "Object does not exist" };
    const refusal = this.#refuseMove(ref, current, after, options);
    if (refusal !== null) return refusal;
    if (after === NO_OBJECT) this.refs.delete(ref);
    else this.refs.set(ref, after);
    return null;
  }

  #refuseMove(
    ref: string,
    current: string,
    after: string,
    options: { force: boolean; role: Role },
  ): RefRefusal | null {
    const blocked = (type: string) =>
      this.rulesFor(ref).some(
        (rule) =>
          rule.type === type && !this.mayBypass(rule.ruleset, options.role),
      );
    const violation = (what: string): RefRefusal => ({
      type: "UNPROCESSABLE",
      message: `Repository rule violations found\n\n${what}\n\n`,
    });
    if (after === NO_OBJECT)
      return blocked("deletion")
        ? violation("Cannot delete this branch")
        : null;
    const forward =
      current === NO_OBJECT ||
      this.history(after).some((commit) => commit.oid === current);
    if (forward) return null;
    if (!options.force)
      return {
        type: "UNPROCESSABLE",
        message: "rejecting non-fast forward update",
      };
    return blocked("non_fast_forward")
      ? violation("Cannot force-push to this branch")
      : null;
  }

  #targets(ruleset: FakeRuleset, ref: string): boolean {
    const matches = (pattern: string): boolean => {
      if (pattern === "~ALL") return true;
      if (pattern === "~DEFAULT_BRANCH")
        return ref === `refs/heads/${this.defaultBranch}`;
      if (/[*?~[]/.test(pattern))
        throw new Defect(`the fake GitHub does not read pattern ${pattern}`);
      return pattern === ref;
    };
    const { include, exclude } = ruleset.conditions.ref_name;
    return include.some(matches) && !exclude.some(matches);
  }

  /** A later time for each edit of a ruleset. */
  #editTime(): number {
    this.#edits += 1;
    return 1_700_000_000_000 + this.#edits * 60_000;
  }
}
