import { sql } from "drizzle-orm/sql";
import type { PublisherMergeRequest } from "@jig/protocol/contract";
import { first, type Queries } from "./connection.ts";
import {
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { readViewerGrants } from "./viewers.ts";

type Report = Extract<
  PublisherMergeRequest["payload"],
  { step: "poll" | "report" }
>;
type Host = Pick<
  StoredEnrollment,
  "hostId" | "boot" | "generation" | "grantRevision"
>;

interface Bound extends Host {
  readonly version: 1;
  readonly epoch: number;
  readonly until: number;
}

interface SendingProof extends Bound {
  readonly identity: Extract<Report, { step: "poll" }>["identity"];
  readonly repositories: readonly string[];
  readonly sends?: undefined;
}

/** A host that holds no merge token and no front secret: its proof counts
 * only toward every host's isolation, never toward sending. */
interface ReportingProof extends Bound {
  /** Always empty. */
  readonly repositories: readonly string[];
  readonly sends: false;
}

type Proof = SendingProof | ReportingProof;

const LIFETIME_MS = 90_000;
const FAMILY = "merge-publisher-proof";

export function proofOf(db: Queries, host: Host, nowMs: number, epoch: number) {
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM event_record
    WHERE p='work' AND family=${FAMILY} AND entity=${host.hostId} AND revision=1`,
  );
  const proof = parseStoredJson(row?.body) as Proof | undefined;
  if (
    proof?.epoch !== epoch ||
    proof.boot !== host.boot ||
    proof.generation !== host.generation ||
    proof.grantRevision !== host.grantRevision ||
    proof.until <= nowMs
  )
    return undefined;
  return proof;
}

export function recordPublisherProof(
  db: Queries,
  host: Host,
  report: Report,
  epoch: number,
  nowMs: number,
) {
  const previous = proofOf(db, host, nowMs, epoch);
  const kind =
    report.step === "poll"
      ? { identity: report.identity, repositories: report.repositories }
      : { repositories: [], sends: false as const };
  if (!report.isolated) {
    return (
      db.all(sql`DELETE FROM event_record WHERE p='work' AND family=${FAMILY}
      AND entity=${host.hostId} RETURNING entity`).length > 0
    );
  }
  if (
    previous &&
    previous.sends === kind.sends &&
    (previous.sends === false ||
      ("identity" in kind && previous.identity === kind.identity)) &&
    canonicalJson(previous.repositories) === canonicalJson(kind.repositories) &&
    previous.until > nowMs + LIFETIME_MS / 2
  )
    return false;
  const proof = {
    version: 1,
    hostId: host.hostId,
    boot: host.boot,
    generation: host.generation,
    grantRevision: host.grantRevision,
    epoch,
    until: nowMs + LIFETIME_MS,
    ...kind,
  } satisfies Proof;
  db.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${FAMILY},${host.hostId},1,${host.hostId},${nowMs},${canonicalJson(proof)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET occurred_ms=excluded.occurred_ms,body=excluded.body`);
  return true;
}

const activeDispatchers = (db: Queries) =>
  readEnrollments(db).filter(
    (host) => host.status === "active" && host.role === "dispatcher",
  );

function oneOwner(db: Queries, nowMs: number) {
  return (
    readViewerGrants(db).filter(
      (grant) =>
        grant.status === "active" &&
        grant.expiresAtMs > nowMs &&
        grant.capabilities.includes("work.merge"),
    ).length === 1
  );
}

export function publisherReady(
  db: Queries,
  proof: Proof,
  nowMs: number,
): proof is SendingProof {
  if (proof.sends === false) return false;
  return (
    proof.identity === "app" ||
    (activeDispatchers(db).length === 1 && oneOwner(db, nowMs))
  );
}

export function availablePublisher(
  repo: string,
  nowMs: number,
  epoch: number,
  db: Queries,
) {
  return activeDispatchers(db).some((host) => {
    const proof = proofOf(db, host, nowMs, epoch);
    return (
      proof?.repositories.includes(repo) && publisherReady(db, proof, nowMs)
    );
  });
}
