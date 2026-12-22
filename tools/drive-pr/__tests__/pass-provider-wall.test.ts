import { describe, expect, test } from "bun:test";
import { observeProviderTransport } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-provider-transport.ts";
import { observeProviderWall } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-provider-wall.ts";

function event(type: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, sessionID: "ses_example01", ...fields });
}

describe("OpenCode provider walls read from the pass stream", () => {
  test("reads a rate limit and its retry delay from fragmented output", () => {
    const observer = observeProviderWall("opencode");
    const line = event("error", {
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 45_000 },
    });
    observer.observe("stderr", Buffer.from(line.slice(0, 40)));
    observer.observe("stderr", Buffer.from(`${line.slice(40)}\n`));
    const block = observer.finish(false);
    expect(block).toMatchObject({
      vendor: "opencode",
      window: "rate-limited",
      source: "the pass's standard error",
    });
    expect(block?.resetAt?.epochMilliseconds).toBe(
      (block?.observedAt.epochMilliseconds ?? 0) + 45_000,
    );
  });

  test("reads a credit refusal from an unterminated line", () => {
    const observer = observeProviderWall("opencode");
    observer.observe(
      "stdout",
      Buffer.from(event("error", { error: { type: "provider.quota" } })),
    );
    expect(observer.finish(false)).toMatchObject({
      vendor: "opencode",
      window: "too-costly",
      resetAt: null,
    });
  });

  test.each(["step_start", "step_finish", "text"])(
    "classifies a credential refusal after %s by whether the model has responded",
    (type) => {
      const observer = observeProviderWall("opencode");
      observer.observe("stdout", Buffer.from(`${event(type)}\n`));
      observer.observe(
        "stderr",
        Buffer.from(event("error", { error: { type: "provider.auth" } })),
      );
      if (type === "step_start") {
        expect(observer.finish(false)).toMatchObject({
          vendor: "opencode",
          window: "unauthorized",
          resetAt: null,
          atStartup: true,
        });
      } else {
        expect(observer.finish(false)).toBeNull();
      }
    },
  );

  test("keeps a spent-credit refusal when a later rate limit reports a reset", () => {
    const observer = observeProviderWall("opencode");
    observer.observe(
      "stdout",
      Buffer.from(
        `${event("error", { error: { type: "provider.quota" } })}\n${event(
          "error",
          { error: { type: "provider.go-limit", retryAfterMs: 45_000 } },
        )}\n`,
      ),
    );
    expect(observer.finish(false)).toMatchObject({
      window: "too-costly",
      resetAt: null,
    });
  });

  test("lets a spent-credit refusal replace a sleepable rate limit", () => {
    const observer = observeProviderWall("opencode");
    observer.observe(
      "stdout",
      Buffer.from(
        `${event("error", {
          error: { type: "provider.rate-limit", retryAfterMs: 45_000 },
        })}\n${event("error", { error: { type: "provider.quota" } })}\n`,
      ),
    );
    expect(observer.finish(false)).toMatchObject({
      window: "too-costly",
      resetAt: null,
    });
  });

  test("clears a startup credential refusal when the model responds", () => {
    const observer = observeProviderWall("opencode");
    const lines = [
      event("error", { error: { type: "provider.auth" } }),
      event("text"),
      event("error", { error: { type: "unknown" } }),
    ];
    observer.observe("stdout", Buffer.from(`${lines.join("\n")}\n`));
    expect(observer.finish(false)).toBeNull();
  });

  test("preserves a usage refusal when a startup credential refusal clears", () => {
    const observer = observeProviderWall("opencode");
    const lines = [
      event("error", { error: { type: "provider.rate-limit" } }),
      event("error", { error: { type: "provider.auth" } }),
      event("text"),
    ];
    observer.observe("stdout", Buffer.from(`${lines.join("\n")}\n`));
    expect(observer.finish(false)).toMatchObject({ window: "rate-limited" });
  });

  test("reports no wall for a pass that recovered from it and exited successfully", () => {
    const observer = observeProviderWall("opencode");
    const lines = [
      event("error", {
        error: { type: "provider.go-limit", retryAfterMs: 45_000 },
      }),
      event("text"),
      event("step_finish", { part: { cost: 0, tokens: {} } }),
    ];
    observer.observe("stdout", Buffer.from(`${lines.join("\n")}\n`));
    expect(observer.finish(true)).toBeNull();
  });

  test("reads a harness transport reset only from a failed pass with no account refusal", () => {
    const reset = event("error", {
      error: {
        type: "unknown",
        message:
          "Transport: ECONNRESET: The socket connection was closed unexpectedly",
      },
    });
    const failed = observeProviderTransport("opencode");
    failed.observe("stderr", Buffer.from(`${reset}\n`));
    expect(failed.finish(false)).toMatchObject({
      code: "ECONNRESET",
      source: "harness",
    });
    const recovered = observeProviderTransport("opencode");
    recovered.observe("stderr", Buffer.from(`${reset}\n`));
    expect(recovered.finish(true)).toBeNull();

    const refused = observeProviderTransport("opencode");
    refused.observe(
      "stdout",
      Buffer.from(
        `${event("error", { error: { type: "provider.quota" } })}\n${reset}\n`,
      ),
    );
    expect(refused.finish(false)).toBeNull();
  });

  test("reads the forwarder's marked 502 jig_upstream_error from a failed pass", () => {
    const observer = observeProviderTransport("opencode");
    observer.observe(
      "stderr",
      Buffer.from(
        'API Error: 502 {"status":502,"transport":"ECONNRESET","error":{"type":"jig_upstream_error","message":"Jig could not reach provider host"}}\n',
      ),
    );
    expect(observer.finish(false)).toMatchObject({
      code: "ECONNRESET",
      source: "forwarder",
    });
  });
});
