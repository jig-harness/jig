// Scope: which answers tell the Hub that a source refused or took its
// credential (#4245). A missing item or a forbidden one says nothing about the
// credential; a bad token or Linear's authentication error does.
import { expect, test } from "bun:test";
import { createHarness, TRACKER } from "../../../core/__tests__/harness.ts";
import { startDeadline } from "../../../core/clock.ts";
import { createGraphqlTransport, GRAPHQL_URL } from "../graphql-transport.ts";
import type { CredentialVerdict, Fetch } from "../http.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function verdicts(source: "github" | "linear", answer: () => Response) {
  const { clock, budget, store } = createHarness({ capacity: 100 });
  const heard: CredentialVerdict[] = [];
  const fetch: Fetch = async () => answer();
  const transport = createGraphqlTransport({
    fetch,
    clock: { ...clock, sleep: async () => "elapsed" as const },
    budget,
    store,
    requestId: () => "request-1",
    source,
    key: TRACKER,
    token: () => "example-token",
    onCredential: (verdict) => heard.push(verdict),
  });
  await transport.send({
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
