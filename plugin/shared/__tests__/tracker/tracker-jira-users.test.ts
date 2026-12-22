import { describe, expect, it } from "bun:test";
import { type Call, jira, routes } from "./jira-fixtures.ts";

describe("Jira adapter: user search", () => {
  it("retries a user search page once when a user is deleted mid-read", async () => {
    const users = Array.from({ length: 101 }, (_, i) => ({
      accountId: `account-${String(i).padStart(3, "0")}`,
      displayName: i === 50 ? "Target" : `User ${i}`,
      emailAddress: i === 50 ? "target@example.com" : `user${i}@example.com`,
    }));
    let live = [...users];
    const { client, calls } = jira(
      routes({
        "GET user/search": (c: Call) => {
          const startAt = Number(c.query.startAt ?? 0);
          const maxResults = Number(c.query.maxResults ?? 50);
          const values = live.slice(startAt, startAt + maxResults);
          if (startAt === 0 && maxResults === 50) live = live.slice(1);
          return values;
        },
      }),
    );
    expect(await client.accountId("target@example.com")).toBe("account-050");
    expect(
      calls
        .filter((c) => c.route === "GET user/search")
        .map((c) => ({
          startAt: Number(c.query.startAt ?? 0),
          maxResults: Number(c.query.maxResults ?? 50),
        })),
    ).toEqual([
      { startAt: 0, maxResults: 50 },
      { startAt: 50, maxResults: 50 },
      { startAt: 49, maxResults: 1 },
      { startAt: 48, maxResults: 1 },
      { startAt: 49, maxResults: 50 },
      { startAt: 99, maxResults: 50 },
      { startAt: 98, maxResults: 1 },
    ]);
  });
});
