// Scope: which answers tell the Hub that a source refused or took its
// credential (#4245). A missing item or a forbidden one says nothing about the
// credential; a bad token or Linear's authentication error does.
import { expect, test } from "bun:test";
import { createHarness, TRACKER } from "../../../core/__tests__/harness.ts";
import { startDeadline } from "../../../core/clock.ts";
import { createGraphqlTransport, GRAPHQL_URL } from "../graphql-transport.ts";
import type { CredentialVerdict, Fetch } from "../http.ts";
import { createRegistryApi } from "../registry-api.ts";
import { createRestTransport } from "../rest-transport.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

function harness(answer: () => Response, token: () => string | undefined) {
  const governed = createHarness({ capacity: 100 });
  const { clock, budget, store } = governed;
  const heard: CredentialVerdict[] = [];
  const fetch: Fetch = async () => answer();
  const http = {
    fetch,
    clock: { ...clock, sleep: async () => "elapsed" as const },
    budget,
    store,
    requestId: () => "request-1",
    key: TRACKER,
    token,
    onCredential: (verdict: CredentialVerdict) => heard.push(verdict),
  };
  return { governed, clock, heard, http };
}

let answered: unknown;

async function verdicts(
  source: "github" | "linear",
  answer: () => Response,
  token: () => string | undefined = () => "example-token",
) {
  const { clock, heard, http } = harness(answer, token);
  const transport = createGraphqlTransport({ ...http, source });
  answered = await transport.send({
    destination: GRAPHQL_URL[source],
    operation: "Sample",
    query: "query Sample { viewer { login } }",
    variables: {},
    deadline: startDeadline(clock, { allowancesMs: [10_000] }),
  });
  return heard;
}

test.each([
  [
    "GitHub's bad token",
    "github",
    json({ message: "Bad credentials" }, 401),
    ["refused"],
  ],
  ["Linear's bad key", "linear", json({}, 401), ["refused"]],
  [
    "Linear's authentication error inside its 400",
    "linear",
    json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, 400),
    ["refused"],
  ],
  [
    "Linear's authentication error inside a success",
    "linear",
    json({ errors: [{ type: "AUTHENTICATION_ERROR" }] }),
    ["refused"],
  ],
  ["an answer", "github", json({ data: {} }), ["accepted"]],
  [
    "an answer with errors about a field",
    "github",
    json({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }),
    ["accepted"],
  ],
  ["a missing item", "github", json({}, 404), []],
  ["a forbidden item", "github", json({ message: "Not accessible" }, 403), []],
  [
    "a spent quota",
    "github",
    new Response("{}", {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    }),
    [],
  ],
  ["a fault", "github", json({}, 502), []],
  ["an unreadable answer", "github", new Response("not json"), []],
] as const)("%s", async (_name, source, response, expected) => {
  expect(await verdicts(source, () => response.clone())).toEqual([...expected]);
});

test("an answer to a token that was replaced meanwhile says nothing", async () => {
  let token = "old-token";
  const replaced = () => {
    token = "new-token";
    return json({ message: "Bad credentials" }, 401);
  };
  expect(await verdicts("github", replaced, () => token)).toEqual([]);
  token = "old-token";
  expect(await verdicts("linear", replaced, () => token)).toEqual([]);
});

test.each([
  ["a bad token", json({ message: "Bad credentials" }, 401), ["refused"]],
  ["an answer", json({}), ["accepted"]],
  ["a missing file", json({}, 404), []],
] as const)("the registry tells %s too", async (_name, response, expected) => {
  const { governed, clock, heard, http } = harness(
    () => response.clone(),
    () => "registry-token",
  );
  const { api } = createRegistryApi({ ...http, governed });
  await api.rest({
    path: "repos/example-owner/registry/contents/x.json",
    signal: new AbortController().signal,
    deadlineAt: clock.wallMs() + 4_000,
  });
  expect(heard).toEqual([...expected]);
});

test("a token file that cannot be read after the answer tells nothing and keeps the answer", async () => {
  let reads = 0;
  const token = () => {
    reads += 1;
    if (reads > 1) throw new Error("token file is gone");
    return "example-token";
  };
  expect(await verdicts("github", () => json({ data: {} }), token)).toEqual([]);
  expect(answered).toEqual({ kind: "success", value: { data: {} } });
});

test.each([
  ["a bad token", 401, "token-1", ["refused"]],
  ["an answer", 200, "token-1", ["accepted"]],
  ["a missing item", 404, "token-1", []],
  ["a late answer to a replaced token", 401, "token-2", []],
] as const)(
  "a REST source tells %s too",
  async (_name, status, next, expected) => {
    let token = "token-1";
    const { clock, heard, http } = harness(
      () => {
        token = next;
        return json({}, status);
      },
      () => token,
    );
    const base = GRAPHQL_URL.linear;
    const transport = createRestTransport({
      ...http,
      base,
      probePath: "/me",
      authorization: () => `Bearer ${token}`,
      quotaReset: () => null,
      longestWaitMs: 60_000,
    });
    await transport.send({
      destination: base,
      operation: "Sample",
      path: "/me",
      deadline: startDeadline(clock, { allowancesMs: [10_000] }),
    });
    expect(heard).toEqual([...expected]);
  },
);
