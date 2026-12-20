/** A confirmed transient provider transport reset, read apart from account refusals. */
import { describe, expect, test } from "bun:test";
import { classifyProviderRefusal } from "../outbound/provider-refusal.ts";
import {
  classifyProviderTransportReset,
  hasProviderTransportReset,
  TRANSPORT_BUDGET_SPENT,
  transportBudgetSpent,
} from "../../../packages/harness/src/shared/outbound/provider-transport.ts";
import { parseMs } from "../time.ts";

const AT = parseMs("2026-12-15T09:00:00.000Z");

describe("a confirmed transient provider transport reset", () => {
  test("reads a harness Transport: ECONNRESET line at a line start", () => {
    for (const line of [
      "Transport: ECONNRESET: The socket connection was closed unexpectedly",
      "[2026-12-15T09:00:00.000Z] Transport: ECONNRESET",
      "API Error: Transport: ECONNRESET (stale keep-alive)",
    ])
      expect(classifyProviderTransportReset(line, AT)).toEqual({
        code: "ECONNRESET",
        source: "harness",
        evidence:
          "the harness reported a Transport: ECONNRESET transport reset",
      });
  });

  test("reads an OpenCode error event whose message names the reset", () => {
    const event = JSON.stringify({
      type: "error",
      error: {
        type: "unknown",
        message:
          "Transport: ECONNRESET: The socket connection was closed unexpectedly",
      },
    });
    expect(classifyProviderTransportReset(event, AT)).toMatchObject({
      code: "ECONNRESET",
      source: "harness",
    });
    expect(hasProviderTransportReset(`prefix\n${event}\n`, AT)).toBe(true);
  });

  test("reads only a forwarder 502 that explicitly reports ECONNRESET", () => {
    const body = JSON.stringify({
      status: 502,
      transport: "ECONNRESET",
      error: {
        type: "jig_upstream_error",
        message: "Jig could not reach provider host api.example",
      },
    });
    expect(classifyProviderTransportReset(body, AT)).toEqual({
      code: "ECONNRESET",
      source: "forwarder",
      evidence: "the provider forwarder answered 502 jig_upstream_error",
    });
    const event = JSON.stringify({
      type: "error",
      error: {
        type: "unknown",
        message: "API Error: 502",
        response: { body },
      },
    });
    expect(classifyProviderTransportReset(event, AT)).toMatchObject({
      source: "forwarder",
    });
    expect(
      classifyProviderTransportReset(`API Error: 502 ${body}\n`, AT),
    ).toMatchObject({ source: "forwarder" });
    expect(
      classifyProviderTransportReset(
        "ERROR: unexpected status 502 from provider (jig_upstream_error)",
        AT,
      ),
    ).toBeNull();
    expect(
      classifyProviderTransportReset(
        JSON.stringify({
          status: 502,
          error: { type: "jig_upstream_error", message: "TLS failed" },
        }),
        AT,
      ),
    ).toBeNull();
  });

  test("is not read from arbitrary tool or test output", () => {
    for (const line of [
      "the test asserts Transport: ECONNRESET is reported",
      "note: Transport: ECONNRESET arrives after a peer closes",
      "HTTP 502 from the test server",
      "ECONNRESET while talking to a database",
      JSON.stringify({ type: "message", text: "Transport: ECONNRESET" }),
    ])
      expect(classifyProviderTransportReset(line, AT)).toBeNull();
  });

  test("is suppressed when an account refusal also appears", () => {
    const reset =
      "Transport: ECONNRESET: The socket connection was closed unexpectedly";
    for (const refusal of [
      "API Error: 401 Unauthorized",
      "API Error: 402 Payment Required",
      "API Error: 429 Too Many Requests",
    ]) {
      const text = `${reset}\n${refusal}\n`;
      expect(classifyProviderTransportReset(text, AT)).toBeNull();
      expect(classifyProviderRefusal(text, AT)).not.toBeNull();
    }
    // The classifier for account refusals never reads the transport form.
    expect(classifyProviderRefusal(reset, AT)).toBeNull();
    expect(
      classifyProviderRefusal(
        JSON.stringify({
          type: "error",
          error: { type: "unknown", message: reset },
        }),
        AT,
      ),
    ).toBeNull();
    expect(
      classifyProviderRefusal(
        JSON.stringify({
          error: { type: "jig_upstream_error", message: "unreachable" },
        }),
        AT,
      ),
    ).toBeNull();
  });

  test("recognises the driver's spent-budget phrase", () => {
    expect(
      transportBudgetSpent(
        `  The ${TRANSPORT_BUDGET_SPENT} (2, drive.pass_transport_retries): stopping.`,
      ),
    ).toBe(true);
    expect(transportBudgetSpent("Restarting: transport retry 1 of 2")).toBe(
      false,
    );
  });
});
