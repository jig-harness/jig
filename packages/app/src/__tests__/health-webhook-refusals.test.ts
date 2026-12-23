import { expect, test } from "bun:test";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

test("Health names the refused webhooks of the last hour by sender, kind and check", async () => {
  const view = setup({
    health: {
      webhookRefusals: [
        {
          source: "github",
          event: "check_suite",
          check: "sender-left",
          code: "invalid-request",
          status: 400,
          count: 3,
          lastAtMs: NOW - minute,
        },
        {
          source: "unknown",
          event: "unknown",
          check: "signature",
          code: "unauthorized",
          status: 401,
          count: 1,
          lastAtMs: NOW - 2 * minute,
        },
      ],
    },
  });
  try {
    await view.settled();
    const text = view.text();
    expect(text).toContain("Refused webhooks in the last hour: 4");
    expect(text).toContain("GitHub · check_suite");
    expect(text).toContain("3 × sender gave up before the answer");
    expect(text).toContain("Unknown sender · unknown event");
    expect(text).toContain("1 × signature did not match (401)");
    expect(text).toContain(new Date(NOW - minute).toISOString());
  } finally {
    view.fleet.dispose();
  }
});

test("Health shows no refused webhooks section when none came", async () => {
  const view = setup({ health: {} });
  try {
    await view.settled();
    expect(view.text()).not.toContain("Refused webhooks");
  } finally {
    view.fleet.dispose();
  }
});
