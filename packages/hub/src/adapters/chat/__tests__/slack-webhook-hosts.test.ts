import { expect, test } from "bun:test";
import { createScriptedClock } from "../../../core/__tests__/scripted-clock.ts";
import { startDeadline } from "../../../core/clock.ts";
import { createSlackWebhookTransport } from "../slack-webhook-transport.ts";

async function post(destination: string, allowLoopbackHttp = false) {
  const calls: Array<{ url: string; redirect: string | undefined }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    return new Response("ok");
  }) as unknown as typeof fetch;
  const result = await createSlackWebhookTransport({
    fetchImpl,
    allowLoopbackHttp,
  }).send({
    destination,
    payload: { text: "ready", unfurl_links: false, unfurl_media: false },
    deadline: startDeadline(createScriptedClock({ wallMs: 1_000 }), {
      allowancesMs: [1_000],
    }),
    nowMs: 1_000,
  });
  return { calls, result };
}

test.each([
  "https://hooks.slack.com/services/T0/B0/x",
  "https://HOOKS.slack.com/services/T0/B0/x",
  "https://hooks.slack-gov.com/services/T0/B0/x",
])("posts a notice to Slack's webhook host: %s", async (destination) => {
  const { calls, result } = await post(destination);
  expect(result.kind).toBe("success");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.redirect).toBe("error");
});

test.each([
  "https://internal.example/services/T0/B0/x",
  "https://hooks.slack.com.evil.example/services/x",
  "https://evilhooks.slack.com/services/x",
  "https://hooks.slack.com@evil.example/services/x",
  "https://evil.example\\@hooks.slack.com/services/x",
  "https://evil.example/#hooks.slack.com",
  "https://hooks.slack.com./services/x",
  "https://169.254.169.254/latest/meta-data",
  "https://127.0.0.1/services/x",
  "http://hooks.slack.com/services/x",
  "http://127.0.0.1/services/x",
])("refuses a destination outside Slack: %s", async (destination) => {
  const { calls, result } = await post(destination);
  expect(result).toEqual({ kind: "refused", code: "access-missing" });
  expect(calls).toEqual([]);
});

test("the loopback opt-in opens no other host", async () => {
  const { calls } = await post("http://internal.example/services/x", true);
  expect(calls).toEqual([]);
});
