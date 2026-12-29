/**
 * The storage port over a synchronous SQLite database through Drizzle: the
 * one implementation every adapter hands the core
 * ([design/control-plane.md § Storage](../../../design/control-plane.md#storage)).
 *
 * An adapter opens its database (`bun:sqlite` in the process adapter,
 * Durable Object SQLite in the Cloudflare one), applies the migrations,
 * and passes the Drizzle database here. Each call checks the unit's signal
 * first, refuses a partition that does not parse and an operation it does
 * not hold, prepares every statement before it sends the first, and runs a
 * change, or a batch of changes, in one synchronous transaction: nothing
 * awaits between its statements, so no other unit's change lands between
 * them.
 *
 * What the platform throws becomes a failure
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)), as the
 * adapter's classifier says, since only the adapter knows its driver's
 * errors: a broken constraint is `refused`, a database lock is `busy`, and
 * a database that otherwise cannot answer is `unavailable`. A `Defect`, or
 * a throw the classifier does not recognize as the database's (an
 * operation's own bug), is thrown on to the unit's defect boundary
 * (`runUnit`), never answered as a failure, so a bug is reported with its
 * stack rather than hidden as an unavailable store.
 */
import { Defect, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { sql } from "../../shared/vendor/drizzle.mjs";
import { parsePartition } from "../core/partitions.ts";
import type {
  BatchResults,
  BatchStep,
  StorageFailureCode,
  StorageOperation,
  StoragePort,
} from "../core/storage.ts";
import type { UnitContext } from "../core/unit.ts";
import { IMPLEMENTATIONS } from "./operations.ts";
import type { HubDatabase, Prepared, PreparedStatement } from "./prepared.ts";

/** One row of SQLite's query plan: what it does for one step of a statement. */
export interface PlanRow {
  readonly detail: string;
}

/** What the contract suite reads beside the port: each operation's query plans. */
export interface StorageInspection {
  /**
   * The query plan of each statement `op` prepares for `input` in
   * `partition`, in the order it sends them; nothing is sent but the
   * plans' own `EXPLAIN QUERY PLAN`.
   */
  explain(
    partition: string,
    op: StorageOperation<unknown, unknown>,
    input: unknown,
  ): Outcome<PlanRow[][], StorageFailureCode>;
  /** The names of the operations this storage holds. */
  readonly operations: readonly string[];
}

/** A failed storage outcome. */
type Failed = {
  ok: false;
  failure: { code: StorageFailureCode; reason: string; cause?: unknown };
};

/**
 * What a throw from the database is: a refusal (a broken constraint), the
 * store being busy or unavailable (closed, unreadable), or a defect
 * (not the database's answer at all).
 */
export type ThrownClass = Exclude<StorageFailureCode, "aborted"> | "defect";

/** What the adapter tells the storage implementation about its driver. */
export interface StorageOptions {
  /** Classifies what the driver, or Drizzle wrapping it, threw. */
  classify(thrown: unknown): ThrownClass;
}

/** The message of what was thrown, for a failure's reason. */
function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

/**
 * What the database threw, as a failure; what the classifier calls a
 * defect, thrown on to the unit's boundary as one. A `Defect` itself is
 * rethrown by each caller's catch before it gets here.
 */
function failureOf(
  what: string,
  thrown: unknown,
  classify: StorageOptions["classify"],
): Failed {
  const kind = classify(thrown);
  if (kind === "refused")
    return failed(
      "refused",
      `${what} broke a constraint: ${messageOf(thrown)}`,
      thrown,
    );
  if (kind !== "defect")
    return failed(kind, `${what} could not run: ${messageOf(thrown)}`, thrown);
  throw new Defect(`${what} threw: ${messageOf(thrown)}`, { cause: thrown });
}

/** Why a call cannot start: the unit stopped, or a partition that does not parse. */
function cannotStart(context: UnitContext, partition: string): Failed | null {
  if (context.signal.aborted)
    return failed("aborted", `${context.unit} was stopped before storage ran`);
  const parsed = parsePartition(partition);
  return parsed.ok ? null : failed("refused", parsed.failure.reason);
}

/** Prepares `op` for `input`, or why it cannot be. */
function prepare(
  db: HubDatabase,
  classify: StorageOptions["classify"],
  partition: string,
  op: StorageOperation<unknown, unknown>,
  input: unknown,
): Outcome<Prepared<unknown>, StorageFailureCode> {
  const implementation = IMPLEMENTATIONS.get(op.name);
  if (implementation === undefined || implementation.op.kind !== op.kind)
    return failed(
      "refused",
      `storage holds no ${op.kind} operation named ${JSON.stringify(op.name)}`,
    );
  try {
    return implementation.prepare(db, partition, input);
  } catch (thrown) {
    if (thrown instanceof Defect) throw thrown;
    return failureOf(`preparing ${op.name}`, thrown, classify);
  }
}

/**
 * Runs `send` in one immediate transaction: SQLite takes the write lock
 * when the transaction starts, so two connections never both read before
 * either writes.
 */
function transact<T>(db: HubDatabase, send: () => T): T {
  return db.transaction(() => send(), { behavior: "immediate" });
}

/**
 * `statement`'s SQL with `EXPLAIN QUERY PLAN` before it, its parameters
 * bound again in order: Drizzle's SQLite dialect writes every parameter as
 * `?` and every value as a parameter, so no other `?` is in its text.
 */
function explainOf(statement: PreparedStatement) {
  const { sql: text, params } = statement.getQuery();
  const pieces = text.split("?");
  const chunks = [sql.raw(`EXPLAIN QUERY PLAN ${pieces[0] ?? ""}`)];
  params.forEach((param, index) => {
    // A value bound when the statement is sent (a placeholder) is null here.
    const value = typeof param === "object" && param !== null ? null : param;
    chunks.push(sql`${value}`, sql.raw(pieces[index + 1] ?? ""));
  });
  return sql.join(chunks);
}

/** The storage port over `db`, and the inspection the contract suite reads. */
/** Whether an error in the cause chain is the database's own: a SQLite error, or one whose message names the database. */
function namesDatabase(thrown: unknown): boolean {
  let link: unknown = thrown;
  for (let depth = 0; depth <= 4 && link instanceof Error; depth++) {
    if (link.name === "SQLiteError" || /database|sqlite/i.test(link.message))
      return true;
    link = link.cause;
  }
  return false;
}

export function createStorage(
  db: HubDatabase,
  { classify }: StorageOptions,
): StoragePort & { readonly inspection: StorageInspection } {
  const run = async <Input, Result>(
    context: UnitContext,
    partition: string,
    op: StorageOperation<Input, Result>,
    input: Input,
  ): Promise<Outcome<Result, StorageFailureCode>> => {
    const stopped = cannotStart(context, partition);
    if (stopped !== null) return stopped;
    const prepared = prepare(
      db,
      classify,
      partition,
      op as StorageOperation<unknown, unknown>,
      input,
    );
    if (!prepared.ok) return prepared;
    try {
      const result =
        op.kind === "change"
          ? transact(db, () => prepared.value.run())
          : prepared.value.run();
      return ok(result as Result);
    } catch (thrown) {
      if (thrown instanceof Defect) throw thrown;
      return failureOf(op.name, thrown, classify);
    }
  };

  const batch = async <
    const Steps extends readonly BatchStep<unknown, unknown>[],
  >(
    context: UnitContext,
    partition: string,
    steps: Steps,
  ): Promise<Outcome<BatchResults<Steps>, StorageFailureCode>> => {
    const stopped = cannotStart(context, partition);
    if (stopped !== null) return stopped;
    const prepared: Prepared<unknown>[] = [];
    for (const { op, input } of steps) {
      if (op.kind !== "change")
        return failed(
          "refused",
          `a batch holds changes only, and ${op.name} reads`,
        );
      const one = prepare(db, classify, partition, op, input);
      if (!one.ok) return one;
      prepared.push(one.value);
    }
    try {
      const results = transact(db, () => prepared.map((p) => p.run()));
      return ok(results as BatchResults<Steps>);
    } catch (thrown) {
      if (thrown instanceof Defect) throw thrown;
      return failureOf(
        `the batch of ${steps.map((s) => s.op.name).join(", ")}`,
        thrown,
        classify,
      );
    }
  };

  const inspection: StorageInspection = {
    operations: [...IMPLEMENTATIONS.keys()],
    explain: (partition, op, input) => {
      const parsed = parsePartition(partition);
      if (!parsed.ok) return failed("refused", parsed.failure.reason);
      const prepared = prepare(db, classify, partition, op, input);
      if (!prepared.ok) return prepared;
      try {
        return ok(
          prepared.value.statements.map((statement) =>
            db.all<PlanRow>(explainOf(statement)),
          ),
        );
      } catch (thrown) {
        if (thrown instanceof Defect) throw thrown;
        return failureOf(`explaining ${op.name}`, thrown, classify);
      }
    },
  };

  /**
   * Classifies a throw from a job step. Unlike the operations above, a
   * step's code is not all database use, so a throw counts only when it is
   * attributable to the database: a SQLite error, or an error naming it.
   */
  const thrownClass = (thrown: unknown) => {
    if (!namesDatabase(thrown)) return null;
    const kind = classify(thrown);
    return kind === "busy" || kind === "unavailable" ? kind : null;
  };

  return { run, batch, thrownClass, inspection };
}
