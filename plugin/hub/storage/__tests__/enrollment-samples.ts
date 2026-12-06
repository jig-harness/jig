import { DIRECTORY_PARTITION, hostPartition } from "../../core/partitions.ts";

/**
 * A sample input for an operation, in a partition, and the searches its
 * statements' query plan must make, each as SQLite names it after
 * `SEARCH` (a covering index named as an index): the table, the index or
 * key, and the columns the search is constrained on.
 */
export interface Sample {
  readonly partition: string;
  readonly input: unknown;
  readonly searches: readonly string[];
}

const HOST = hostPartition("sample-host");
const SCOPE = { repositories: ["acme/widgets"], queues: [] };
const IDENTITY_KEY =
  "hub_identity USING INDEX sqlite_autoindex_hub_identity_1 (partition=?)";
const JOIN_KEY =
  "hub_joins USING INDEX sqlite_autoindex_hub_joins_1 (partition=? AND code=?)";
const HOST_KEY =
  "hub_enrollments USING INDEX sqlite_autoindex_hub_enrollments_1 (partition=? AND host=?)";
const CREDENTIAL_KEY =
  "hub_enrollments USING INDEX hub_enrollments_credential (partition=? AND credential_hash=?)";
const inDirectory = (input: unknown, ...searches: string[]): Sample => ({
  partition: DIRECTORY_PARTITION,
  input,
  searches,
});

/** The enrollment and report index cases every storage adapter must satisfy. */
export function enrollmentSamples(
  now: number,
): Record<string, readonly Sample[]> {
  const join = {
    ...SCOPE,
    name: "test",
    user: "test",
    machineId: "test-machine",
    version: "0.1.0",
    releaseAt: now,
    publicKey: "test-public-key",
  };
  return {
    ensureIdentity: [
      inDirectory({ publicKey: "public", privateKey: "private" }, IDENTITY_KEY),
    ],
    getIdentity: [inDirectory(null, IDENTITY_KEY)],
    admitJoin: [
      inDirectory(
        { address: "127.0.0.1", id: "request", now },
        "hub_join_attempts USING INDEX hub_join_attempts_address (partition=? AND address=? AND received_at>?)",
      ),
    ],
    openJoin: [
      inDirectory({
        code: "ABCD2345",
        pollHash: "poll",
        address: "127.0.0.1",
        request: join,
        expiresAt: now,
      }),
    ],
    findJoin: [
      inDirectory({ code: "ABCD2345", now }, JOIN_KEY),
      inDirectory(
        { pollHash: "poll", now },
        "hub_joins USING INDEX hub_joins_poll (partition=? AND poll_hash=?)",
      ),
    ],
    approveJoin: [
      inDirectory(
        {
          code: "ABCD2345",
          now,
          actor: "admin",
          grant: "grant",
          refused: false,
          scope: SCOPE,
          fingerprint: "key",
        },
        JOIN_KEY,
      ),
    ],
    redeemJoin: [
      inDirectory(
        {
          code: "ABCD2345",
          now,
          grant: "grant",
          host: "sample-host",
          request: join,
          scope: SCOPE,
          credentialHash: "host-token",
          watchHash: "watch-token",
          expiresAt: now + 1,
        },
        JOIN_KEY,
      ),
    ],
    authenticateHost: [
      inDirectory(
        { hash: "host-token", now },
        CREDENTIAL_KEY,
        "hub_enrollments USING INDEX hub_enrollments_watch (partition=? AND watch_hash=?)",
        "hub_enrollments USING INDEX hub_enrollments_next (partition=? AND next_hash=?)",
      ),
    ],
    promoteHostCredential: [
      inDirectory(
        { hash: "host-token", now },
        "hub_enrollments USING INDEX hub_enrollments_next (partition=? AND next_hash=?)",
        CREDENTIAL_KEY,
        CREDENTIAL_KEY,
      ),
    ],
    offerRotation: [
      inDirectory(
        {
          host: "sample-host",
          currentHash: "host-token",
          nextHash: "next",
          expiresAt: now + 1,
          now,
        },
        CREDENTIAL_KEY,
      ),
    ],
    revokeHost: [
      inDirectory({ host: "sample-host", now, actor: "admin" }, HOST_KEY),
    ],
    listHosts: [
      inDirectory(
        null,
        "hub_enrollments USING INDEX sqlite_autoindex_hub_enrollments_1 (partition=?)",
      ),
    ],
    readCheckpoint: [
      {
        partition: HOST,
        input: { incarnation: "test-incarnation" },
        searches: [
          "hub_report_checkpoints USING INDEX sqlite_autoindex_hub_report_checkpoints_1 (partition=? AND incarnation=?)",
        ],
      },
    ],
    readLineReport: [
      {
        partition: HOST,
        input: { incarnation: "test-incarnation", repository: "acme/widgets" },
        searches: [
          "hub_reports USING INDEX sqlite_autoindex_hub_reports_1 (partition=? AND incarnation=? AND repository=? AND kind=?)",
        ],
      },
    ],
    writeReport: [
      {
        partition: HOST,
        input: {
          incarnation: "test-incarnation",
          now,
          records: [
            {
              repository: "acme/widgets",
              kind: "line",
              key: "key-1",
              generation: 1,
              revision: 1,
              body: {},
            },
            {
              repository: "acme/widgets",
              kind: "line",
              key: "key-2",
              generation: 1,
              revision: 2,
              body: {},
            },
          ],
        },
        searches: [
          "hub_report_checkpoints USING INDEX sqlite_autoindex_hub_report_checkpoints_1 (partition=? AND incarnation=?)",
          "hub_report_checkpoints USING INDEX hub_report_checkpoints_retired (partition=? AND retired_at=?)",
          ...Array<string>(2).fill(
            "hub_reports USING INDEX sqlite_autoindex_hub_reports_1 (partition=? AND incarnation=? AND repository=? AND kind=? AND key=?)",
          ),
        ],
      },
    ],
  };
}
