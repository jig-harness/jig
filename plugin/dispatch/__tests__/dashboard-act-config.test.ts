/**
 * `dashboard.acts` in the machine file, the reader's fingerprint of it, and
 * the pure parts of the act route: the front's headers read as a grant, and
 * `jig send`'s plan rows read back.
 */
import { describe, expect, it } from "bun:test";
import { readerSettings } from "../dashboard-reader.ts";
import {
  decodeWords,
  grantsActs,
  ungranted,
} from "../lib/dashboard-act-guard.ts";
import { actSettings } from "../lib/dashboard-acts.ts";
import {
  planRow,
  sendEnvironment,
  writesAsLogin,
} from "../lib/dashboard-act-send.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";

const parse = (dashboard: string) =>
  parseMachineConfigText(
    `accounts: []\ndashboard:\n${dashboard}\n`,
    "/fixture/machine.yaml",
  );
const BESIDE = [
  "  listen: 127.0.0.1:8765",
  "  socket: /run/user/1000/d.sock",
  "  front: https://host.example.ts.net:8443/",
].join("\n");

describe("dashboard.acts in the machine file", () => {
  it("is off unless the file names it", () => {
    expect(parse(BESIDE)).toMatchObject({
      ok: true,
      value: { dashboardActs: null },
    });
  });

  it("reads its logins lower-cased, each once, beside socket and front", () => {
    const parsed = parse(
      `${BESIDE}\n  acts:\n    logins: [Me@Example.com, me@example.com, two@example.com]`,
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        dashboardActs: { logins: ["me@example.com", "two@example.com"] },
      },
    });
    if (parsed.ok)
      expect(actSettings(parsed.value)).toEqual({
        logins: ["me@example.com", "two@example.com"],
        front: "https://host.example.ts.net:8443/",
      });
  });

  const refusals: Array<[string, string, string]> = [
    [
      "no socket",
      "  listen: 127.0.0.1:8765\n  require_token: false\n  front: https://host.example.ts.net:8443/\n  acts: {logins: [me@example.com]}",
      "dashboard.socket",
    ],
    [
      "no front",
      "  listen: 127.0.0.1:8765\n  socket: /run/user/1000/d.sock\n  acts: {logins: [me@example.com]}",
      "dashboard.front",
    ],
    ["an empty logins list", `${BESIDE}\n  acts: {logins: []}`, "logins"],
    ["no logins", `${BESIDE}\n  acts: {}`, "logins"],
    [
      "a login that is no text",
      `${BESIDE}\n  acts: {logins: [42]}`,
      "logins[0]",
    ],
    [
      "a list in place of the mapping",
      `${BESIDE}\n  acts: [me@example.com]`,
      "mapping",
    ],
    ["true in place of the mapping", `${BESIDE}\n  acts: true`, "mapping"],
    [
      "an unknown key",
      `${BESIDE}\n  acts: {logins: [me@example.com], merge: true}`,
      "merge",
    ],
  ];
  for (const [what, text, named] of refusals)
    it(`refuses ${what}`, () => {
      const parsed = parse(text);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.failure.reason).toContain(named);
    });

  it("changes the reader's fingerprint only when set", () => {
    const listen = { host: "127.0.0.1", port: 8765 };
    const base = readerSettings(listen, true, [], "/a.sock");
    expect(readerSettings(listen, true, [], "/a.sock", null)).toBe(base);
    const acts = { logins: ["me@example.com"], front: "https://h.ts.net/" };
    const withActs = readerSettings(listen, true, [], "/a.sock", acts);
    expect(withActs).not.toBe(base);
    expect(
      readerSettings(listen, true, [], "/a.sock", {
        ...acts,
        logins: ["two@example.com"],
      }),
    ).not.toBe(withActs);
  });
});

describe("the front's headers", () => {
  const grant = JSON.stringify({
    "jig-harness.dev/cap/dashboard": [{ acts: true }],
  });

  it("decodes RFC 2047 words, Q and B, split or whole, and leaves plain text", () => {
    expect(decodeWords("=?utf-8?q?caf=C3=A9_au_lait?=")).toBe("café au lait");
    expect(decodeWords("=?UTF-8?Q?ab?= =?UTF-8?Q?cd?=")).toBe("abcd");
    expect(
      decodeWords(`=?utf-8?b?${Buffer.from("é").toString("base64")}?=`),
    ).toBe("é");
    expect(decodeWords(grant)).toBe(grant);
    expect(decodeWords("=?utf-8?q?ab?= trailing")).toBe(
      "=?utf-8?q?ab?= trailing",
    );
  });

  it("grants acts only for the capability with acts: true", () => {
    expect(grantsActs(grant)).toBe(true);
    expect(grantsActs(null)).toBe(false);
    expect(grantsActs("not json")).toBe(false);
    expect(
      grantsActs(
        JSON.stringify({ "jig-harness.dev/cap/dashboard": [{ acts: "true" }] }),
      ),
    ).toBe(false);
    expect(
      grantsActs(JSON.stringify({ "example.com/cap/other": [{ acts: true }] })),
    ).toBe(false);
    expect(
      grantsActs(
        JSON.stringify({
          "jig-harness.dev/cap/dashboard": [{}, { acts: true }],
        }),
      ),
    ).toBe(true);
  });

  it("needs a listed login and the capability together", () => {
    const logins = ["me@example.com"];
    expect(
      ungranted(
        { login: "ME@example.com", device: null, capable: true },
        logins,
      ),
    ).toBeNull();
    expect(
      ungranted(
        { login: "me@example.com", device: null, capable: false },
        logins,
      ),
    ).toContain("capability");
    expect(
      ungranted(
        { login: "x@example.com", device: null, capable: true },
        logins,
      ),
    ).toContain("not in");
    expect(
      ungranted({ login: null, device: null, capable: true }, logins),
    ).toContain("no tailnet login");
  });
});

describe("jig send's plan read back", () => {
  const plan = [
    "jig send drive@o/r#1 hold (dry run)",
    "  repository o/r",
    "  writes as  octocat, the login the forge client here is signed in as",
    "  undo       jig send drive@o/r#1 release,",
    "             which removes the label",
    "  note       none",
  ].join("\n");

  it("reads a row with its continuation lines, and the login it writes as", () => {
    expect(planRow(plan, "undo")).toBe(
      "jig send drive@o/r#1 release,\nwhich removes the label",
    );
    expect(planRow(plan, "earlier")).toBeNull();
    expect(writesAsLogin(plan)).toBe("octocat");
    expect(writesAsLogin("no rows")).toBeNull();
  });

  it("drops the line's variables and marks the send as the hub's", () => {
    expect(
      sendEnvironment({
        HOME: "/h",
        JIG_LAUNCH: "l",
        JIG_DISPATCHED_FROM: "d",
        DRIVE_PR_STATE: "s",
        JIG_HOME: "/j",
        JIG_SEND_VIA: "other",
        UNSET: undefined,
      }),
    ).toEqual({ HOME: "/h", JIG_HOME: "/j", JIG_SEND_VIA: "hub" });
  });
});
