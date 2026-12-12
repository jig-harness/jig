import { DIRECTORY_PARTITION, hostPartition } from "../../core/partitions.ts";
import type { Sample } from "./enrollment-samples.ts";

const HOST = hostPartition("sample-host");
const T0 = 1_800_000_000_000;

export const FEED_SAMPLES: Record<string, readonly Sample[]> = {
  syncViewerGrants: [
    {
      partition: DIRECTORY_PARTITION,
      input: {
        grants: [{ viewer: "alice@example.com", repositories: "all" }],
        actor: "jig-hub",
        now: T0,
      },
      searches: [
        "hub_viewer_grants USING INDEX sqlite_autoindex_hub_viewer_grants_1 (partition=?)",
        "hub_viewer_grants USING INDEX sqlite_autoindex_hub_viewer_grants_1 (partition=? AND viewer=?)",
      ],
    },
  ],
  readViewerGrants: [
    {
      partition: DIRECTORY_PARTITION,
      input: {},
      searches: [
        "hub_viewer_grants USING INDEX sqlite_autoindex_hub_viewer_grants_1 (partition=?)",
      ],
    },
  ],
  readActiveIncarnation: [
    {
      partition: HOST,
      input: {},
      searches: [
        "hub_report_checkpoints USING INDEX hub_report_checkpoints_retired (partition=? AND retired_at=?)",
      ],
    },
  ],
  readHostProjections: [
    {
      partition: HOST,
      input: { repositories: ["acme/widgets"] },
      searches: [
        "hub_feed_projections USING INDEX sqlite_autoindex_hub_feed_projections_1 (partition=? AND repository=?)",
      ],
    },
    {
      partition: HOST,
      input: {},
      searches: [
        "hub_feed_projections USING INDEX sqlite_autoindex_hub_feed_projections_1 (partition=?)",
      ],
    },
  ],
  rebuildHostProjections: [
    {
      partition: HOST,
      input: {
        host: "sample-host",
        incarnation: "inc-1",
        repositories: ["acme/widgets"],
        now: T0,
      },
      searches: [
        "hub_reports USING INDEX hub_reports_projection (partition=? AND incarnation=? AND repository=? AND kind=?)",
        "hub_reports USING INDEX hub_reports_projection (partition=? AND incarnation=? AND repository=? AND kind=?)",
        "hub_reports USING INDEX sqlite_autoindex_hub_reports_1 (partition=? AND incarnation=?)",
      ],
    },
    {
      partition: HOST,
      input: {
        host: "sample-host",
        incarnation: "inc-1",
        now: T0,
      },
      searches: [
        "hub_reports USING INDEX hub_reports_projection (partition=? AND incarnation=? AND repository=? AND kind=?)",
        "hub_reports USING INDEX hub_reports_projection (partition=? AND incarnation=? AND repository=? AND kind=?)",
        "hub_reports USING INDEX sqlite_autoindex_hub_reports_1 (partition=? AND incarnation=?)",
      ],
    },
  ],
  readHostChanges: [
    {
      partition: HOST,
      input: { incarnation: "inc-1", afterRevision: 0, limit: 100 },
      searches: [
        "hub_reports USING INDEX hub_reports_incarnation_rev (partition=? AND incarnation=? AND revision>?)",
      ],
    },
  ],
  readHostOutcomes: [
    {
      partition: HOST,
      input: { fromMs: T0 - 60_000, toMs: T0, limit: 100 },
      searches: [
        "hub_reports USING INDEX hub_reports_time (partition=? AND reported_at>? AND reported_at<?)",
      ],
    },
  ],
  readHostReceipt: [
    {
      partition: HOST,
      input: { runId: "run-1" },
      searches: [
        "hub_reports USING INDEX hub_reports_kind_key (partition=? AND kind=? AND key=?)",
      ],
    },
  ],
  readHostThreadRecords: [
    {
      partition: HOST,
      input: { incarnation: "inc-1", repository: "acme/widgets", limit: 100 },
      searches: ["hub_reports USING INDEX hub_reports_time (partition=?)"],
    },
  ],
};

export const FEED_TRIM_SAMPLES: readonly Sample[] = [
  {
    partition: HOST,
    input: {
      table: "hub_feed_projections",
      column: "updated_at",
      before: T0,
      limit: 500,
    },
    searches: [
      "hub_feed_projections USING INDEX hub_feed_projections_updated (partition=? AND updated_at<?)",
      "hub_feed_projections USING INTEGER PRIMARY KEY (rowid=?)",
    ],
  },
];
