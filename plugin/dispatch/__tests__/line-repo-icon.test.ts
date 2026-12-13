/**
 * Repository icons flow from a tick's read (`LineRepo.icon`) into the state
 * database, survive unread merges, and pass through the hub's snapshot fold;
 * an unsafe icon value is stripped at both read boundaries, keeping the rest
 * of the entry and the line.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  foldHostRepoRecords,
  foldHubSnapshot,
} from "../../hub/core/feed-fold.ts";
import { lineRecords } from "../../hub/host/line-parts.ts";
import { buildLine } from "../lib/line.ts";
import { mergeLine, readBy } from "../lib/line-merge.ts";
import { readLine, writeLine } from "../lib/line-store.ts";
import { closeStateDb } from "../lib/state.ts";
import { input, report } from "./line-fixtures.ts";

const SVG_ICON = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
).toString("base64")}`;

describe("LineRepo.icon", () => {
  it("flows from RepoLineInput into LineSnapshot and persists in line-store", () => {
    const repo = report();
    const line = buildLine(
      input({
        reports: [repo],
        inputs: new Map([
          [
            repo.path,
            {
              drives: [],
              known: [],
              sessions: { ok: true, source: "test", workspaces: [] },
              icon: SVG_ICON,
            },
          ],
        ]),
      }),
    );
    expect(line.repos[0]?.icon).toBe(SVG_ICON);

    const root = mkdtempSync(join(tmpdir(), "jig-line-icon-"));
    try {
      writeLine(line, "{}", root);
      const read = readLine(root);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.value?.repos[0]?.icon).toBe(SVG_ICON);

      const bad = {
        ...line,
        repos: [{ ...line.repos[0], icon: "https://example.com/icon.png" }],
      };
      writeLine(bad as unknown as typeof line, "{}", root);
      // An invalid icon is stripped at the read boundary, the way the hub's
      // fold strips one: the rest of the line still reads.
      const stripped = readLine(root);
      expect(stripped.ok).toBe(true);
      if (stripped.ok) {
        expect(stripped.value?.repos[0]?.icon).toBeUndefined();
        expect(stripped.value?.repos[0]?.path).toBe(line.repos[0]?.path);
      }
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves the previous icon when a later tick fails to open the repository", () => {
    const repo = report();
    const first = readBy(
      buildLine(
        input({
          reports: [repo],
          inputs: new Map([
            [
              repo.path,
              {
                drives: [],
                known: [],
                sessions: { ok: true, source: "test", workspaces: [] },
                icon: SVG_ICON,
              },
            ],
          ]),
        }),
      ),
      "run-1",
      "2026-04-01T09:00:00.000Z",
    );
    const failedOpen = readBy(
      buildLine(
        input({
          runId: "run-2",
          startedAt: "2026-04-01T09:05:00.000Z",
          finishedAt: "2026-04-01T09:05:01.000Z",
          reports: [
            report({
              slug: null,
              refused: "cannot open clone",
              refusedStep: "lookup",
            }),
          ],
        }),
      ),
      "run-2",
      "2026-04-01T09:05:00.000Z",
    );
    const merged = mergeLine(first, failedOpen, [{ path: repo.path }], "fresh");
    expect(merged.repos[0]?.icon).toBe(SVG_ICON);
  });

  it("carries valid icons through hub replication and strips unsafe ones", () => {
    const repo = report();
    const line = buildLine(
      input({
        reports: [repo],
        inputs: new Map([
          [
            repo.path,
            {
              drives: [],
              known: [],
              sessions: { ok: true, source: "test", workspaces: [] },
              icon: SVG_ICON,
            },
          ],
        ]),
      }),
    );
    const [record] = [...lineRecords(line)];
    expect(record).toBeDefined();
    if (!record) throw new Error("missing line record");

    const projection = foldHostRepoRecords({
      host: "host-a",
      incarnation: "inc-1",
      repository: record.repository,
      line: record.body as Record<string, unknown>,
      lineRevision: 1,
      lineReportedAt: 1_700_000_000_000,
      rows: [],
    });
    const folded = foldHubSnapshot({
      hosts: [
        {
          host: "host-a",
          name: "Alpha",
          incarnation: "inc-1",
          version: "0.1.0",
          repositories: [record.repository],
          lastReportAt: 1_700_000_000_000,
          health: "green",
        },
      ],
      projections: [projection],
      health: null,
      nowMs: 1_700_000_001_000,
    });
    expect(folded?.repos[0]?.icon).toBe(SVG_ICON);

    const poisonedBody = {
      ...(record.body as Record<string, unknown>),
      repo: {
        ...((record.body as Record<string, unknown>).repo as Record<
          string,
          unknown
        >),
        icon: "javascript:alert(1)",
      },
    };
    const sanitized = foldHostRepoRecords({
      host: "host-a",
      incarnation: "inc-1",
      repository: record.repository,
      line: poisonedBody,
      lineRevision: 2,
      lineReportedAt: 1_700_000_002_000,
      rows: [],
    });
    expect(sanitized.line?.repo.icon).toBeUndefined();
  });
});
