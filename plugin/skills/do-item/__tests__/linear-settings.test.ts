import { describe, expect, it } from "bun:test";
import { parseTrackerConfig } from "../../../shared/tracker/config.ts";

const tracker = (linear: unknown) =>
  parseTrackerConfig({
    issue_tracker: { adapter: "linear", team: "ENG", linear },
  });

describe("issue_tracker.linear", () => {
  it("reads an application's two credential references", () => {
    expect(
      tracker({
        app: {
          client_id: "op://vault/linear-app/client-id",
          client_secret: "op://vault/linear-app/client-secret",
        },
      }).linear,
    ).toEqual({
      app: {
        clientId: "op://vault/linear-app/client-id",
        clientSecret: "op://vault/linear-app/client-secret",
      },
    });
    expect(tracker(undefined).linear).toEqual({ app: null });
  });

  it("refuses a value that is not a reference without showing it, a missing half and an unknown key", () => {
    const pasted = "lin_oauth_secret_value_0123456789abcdef";
    const refusal = (() => {
      try {
        tracker({
          app: { client_id: "op://vault/app/id", client_secret: pasted },
        });
        return "";
      } catch (err) {
        return (err as Error).message;
      }
    })();
    expect(refusal).toContain("issue_tracker.linear.app.client_secret");
    expect(refusal).not.toContain(pasted);
    expect(() => tracker({ app: { client_id: "op://vault/app/id" } })).toThrow(
      "issue_tracker.linear.app.client_secret",
    );
    expect(() => tracker({ application: {} })).toThrow(
      "issue_tracker.linear.application is not a setting",
    );
    expect(() =>
      tracker({
        app: {
          client_id: "op://a/b",
          client_secret: "op://a/c",
          scope: "write",
        },
      }),
    ).toThrow("issue_tracker.linear.app.scope is not a setting");
    expect(() => tracker("on")).toThrow(
      "issue_tracker.linear must be a mapping",
    );
  });
});
