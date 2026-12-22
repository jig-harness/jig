import { describe, expect, it } from "bun:test";
import { type Call, jira, routes } from "./jira-fixtures.ts";

describe("Jira adapter: site labels", () => {
  it("recovers a label deleted while the site's labels page, retrying once", async () => {
    const original = Array.from(
      { length: 1001 },
      (_, i) => `label-${String(i).padStart(4, "0")}`,
    );
    let live = [...original];
    const { t, calls } = jira(
      routes({
        "GET label": (c: Call) => {
          const startAt = Number(c.query.startAt ?? 0);
          const maxResults = Number(c.query.maxResults ?? 1000);
          const values = live.slice(startAt, startAt + maxResults);
          const answer = {
            values,
            startAt,
            maxResults,
            isLast: startAt + maxResults >= live.length,
          };
          if (startAt === 0 && maxResults === 1000) live = live.slice(1);
          return answer;
        },
      }),
    );
    expect(await t.listLabels()).toEqual(
      [...original]
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ name, group: null })),
    );
    expect(
      calls.map((c) => ({
        startAt: Number(c.query.startAt ?? 0),
        maxResults: Number(c.query.maxResults ?? 1000),
      })),
    ).toEqual([
      { startAt: 0, maxResults: 1000 },
      { startAt: 1000, maxResults: 1000 },
      { startAt: 999, maxResults: 1 },
      { startAt: 998, maxResults: 1 },
      { startAt: 999, maxResults: 1000 },
    ]);
  });
});
