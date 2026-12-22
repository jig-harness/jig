import { describe, expect, it } from "bun:test";
import { jiraAuthorization } from "../../../../packages/harness/src/shared/tracker/jira/credential.ts";
import {
  httpTransport,
  httpFailure,
} from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import {
  type Call,
  GATEWAY,
  issue,
  jira,
  MEMBER,
  routes,
  tokenRun,
} from "./jira-fixtures.ts";

describe("Jira authentication before protected reads", () => {
  for (const status of [401, 403])
    it(`names the credential for HTTP ${status} at every request boundary`, () => {
      const error = httpFailure(
        status,
        new Headers(),
        "refused",
        "POST issue/ENG-1/comment",
      );
      expect(error.message).toContain("JIRA_EMAIL");
      expect(error.message).toContain("JIRA_API_TOKEN");
      expect(error.message).toContain("JIRA_BEARER_TOKEN");
      expect(error.message).toContain("JIRA_TOKEN_COMMAND");
      expect(error.message).toContain(
        "https://id.atlassian.com/manage-profile/security/api-tokens",
      );
      expect(error.unavailable).toBe(false);
    });

  it("names the account scopes when the gateway refuses the profile read for its scope", async () => {
    const { client } = jira(
      routes({
        "GET myself": httpFailure(
          401,
          new Headers(),
          '{"code":401,"message":"Unauthorized; scope does not match"}',
          "GET myself",
        ),
      }),
    );
    const refused = client.issue("ENG-1");
    await expect(refused).rejects.toThrow("JIRA_BEARER_TOKEN");
    await expect(refused).rejects.toThrow(
      "read:jira-user scope, or all of the granular read:application-role:jira, read:group:jira, read:user:jira and read:avatar:jira scopes",
    );
  });

  for (const answer of [
    '{"code":401,"message":"Unauthorized"}',
    '{"errorMessages":["Client must be authenticated to access this resource."]}',
  ])
    it(`gives a dead token's profile read the credential guidance alone: ${answer}`, async () => {
      const { client } = jira(
        routes({
          "GET myself": httpFailure(401, new Headers(), answer, "GET myself"),
        }),
      );
      const refused = client.issue("ENG-1");
      await expect(refused).rejects.toThrow("JIRA_BEARER_TOKEN");
      const error = await refused.catch((e: unknown) => e);
      expect(String(error)).not.toContain("read:jira-user");
    });

  for (const what of ["GET issue/ENG-1", "GET priority/search"])
    it(`leaves the account scopes out of a scope refusal on ${what}`, () => {
      const error = httpFailure(
        401,
        new Headers(),
        '{"code":401,"message":"Unauthorized; scope does not match"}',
        what,
      );
      expect(error.message).toContain(`HTTP 401 on ${what}`);
      expect(error.message).toContain("scope does not match");
      expect(error.message).toContain("JIRA_BEARER_TOKEN");
      expect(error.message).not.toContain("read:jira-user");
    });

  it("leaves the account scopes out of a refusal that is not about them", () => {
    const error = httpFailure(403, new Headers(), "refused", "GET issue/ENG-1");
    expect(error.message).not.toContain("read:jira-user");
  });

  for (const fields of [false, true]) {
    it(`refuses anonymous reads before ${fields ? "field resolution" : "an issue's 404"}`, async () => {
      const { client, calls } = jira(
        routes({
          "GET myself": httpFailure(
            401,
            new Headers(),
            "anonymous",
            "GET myself",
          ),
          "GET field": [{ id: "summary", name: "Summary" }],
          "GET issue/ENG-1": httpFailure(
            404,
            new Headers(),
            "hidden",
            "GET issue/ENG-1",
          ),
        }),
        fields
          ? {
              issue_tracker: { jira: { field_labels: { Product: "Product" } } },
            }
          : {},
      );
      await expect(client.issue("ENG-1")).rejects.toThrow("JIRA_API_TOKEN");
      expect(calls.map((c) => c.route)).toEqual(["GET myself"]);
    });
  }

  it("does not accept an anonymous profile served with HTTP 200", async () => {
    const { client } = jira(routes({ "GET myself": {} }));
    await expect(client.issue("ENG-1")).rejects.toThrow("JIRA_API_TOKEN");
  });

  it("verifies identity before a search can return an anonymous population", async () => {
    const { client, calls } = jira(
      routes({
        "GET myself": httpFailure(
          401,
          new Headers(),
          "anonymous",
          "GET myself",
        ),
        "POST search/jql": { issues: [], isLast: true },
      }),
    );
    await expect(client.search("project = ENG", "test search")).rejects.toThrow(
      "JIRA_API_TOKEN",
    );
    expect(calls.map((c) => c.route)).toEqual(["GET myself"]);
  });

  it("retries a refused profile without caching anonymous fields, then shares its success", async () => {
    let profiles = 0;
    const { client, calls } = jira(
      routes({
        "GET myself": () =>
          ++profiles === 1
            ? httpFailure(401, new Headers(), "anonymous", "GET myself")
            : MEMBER,
        "GET field": [
          { id: "customfield_1", name: "Product", schema: { type: "string" } },
        ],
        "GET issue/ENG-1": issue({ key: "ENG-1" }),
      }),
      { issue_tracker: { jira: { field_labels: { Product: "Product" } } } },
    );
    await expect(client.fieldLabels()).rejects.toThrow("JIRA_API_TOKEN");
    await Promise.all([client.fieldLabels(), client.issue("ENG-1")]);
    await client.issue("ENG-1");
    expect(calls.map((c) => c.route)).toEqual([
      "GET myself",
      "GET myself",
      "GET field",
      "GET issue/ENG-1",
      "GET issue/ENG-1",
    ]);
  });

  it("lets a cancelled caller stop waiting for a shared authentication read while another waiter keeps it alive", async () => {
    let finish!: (profile: unknown) => void;
    const profile = new Promise((resolve) => {
      finish = resolve;
    });
    const { client, calls } = jira(
      routes({
        "GET myself": () => profile,
        "GET issue/ENG-1": issue({ key: "ENG-1" }),
      }),
    );
    const controller = new AbortController();
    const stopped = client.issue("ENG-1", controller.signal);
    const continuing = client.issue("ENG-1");
    controller.abort();
    await expect(stopped).rejects.toThrow();
    finish(MEMBER);
    await continuing;
    expect(calls.map((c) => c.route)).toEqual([
      "GET myself",
      "GET issue/ENG-1",
    ]);
  });

  it("cancels an in-flight authentication read once its last waiter aborts", async () => {
    const { client, calls } = jira(
      routes({
        "GET myself": (call: Call) =>
          new Promise((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new Error("aborted myself")),
            );
          }),
      }),
    );
    const controller = new AbortController();
    const stopped = client.authenticate(controller.signal);
    controller.abort();
    await expect(stopped).rejects.toThrow();
    expect(calls[0]?.signal?.aborted).toBe(true);
  });
});

describe("Jira audit reach authentication", () => {
  for (const projectStatus of [404, 200])
    it(`refuses a credential before the project's HTTP ${projectStatus}`, async () => {
      const { t, calls } = jira(
        routes({
          "GET myself": httpFailure(
            401,
            new Headers(),
            "refused",
            "GET myself",
          ),
          "GET project/ENG":
            projectStatus === 404
              ? httpFailure(404, new Headers(), "hidden", "GET project/ENG")
              : {},
        }),
      );
      await expect(t.reach()).rejects.toThrow("JIRA_API_TOKEN");
      expect(calls.map((c) => c.route)).toEqual(["GET myself"]);
    });

  it("renews a stale command token before checking the project", async () => {
    let runs = 0;
    const auth = jiraAuthorization(
      { kind: "command", argv: ["broker"] },
      {
        runner: async () => tokenRun(++runs === 1 ? "stale" : "fresh"),
      },
    );
    const paths: string[] = [];
    const transport = httpTransport(GATEWAY, auth, (async (url, init) => {
      const path = new URL(String(url)).pathname.split("/rest/api/3/")[1];
      paths.push(String(path));
      if (new Headers(init?.headers).get("Authorization") === "Bearer stale")
        return new Response("refused", { status: 401 });
      return Response.json(path === "myself" ? MEMBER : {});
    }) as typeof fetch);
    const { t } = jira((call) =>
      transport({ method: call.method, path: call.path }),
    );
    await t.reach();
    expect(runs).toBe(2);
    expect(paths).toEqual(["myself", "myself", "project/ENG"]);
  });
});
