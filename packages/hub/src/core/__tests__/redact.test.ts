import { describe, expect, test } from "bun:test";
import {
  type LogEventRegistry,
  type LogInput,
  encodeEntry,
  projectLogRecord,
} from "../log-record.ts";
import { safeToken, scrub } from "../redact.ts";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

const EVENTS: LogEventRegistry = {
  "hub.lease.renewal-failed": {
    attempt: "finite",
    held: "flag",
    code: { codes: ["unreachable"] },
    count: "finite",
    ok: "flag",
    scope: "identifier",
    plain: "identifier",
  },
};

/** Each secret as it might be pasted into text, with the part that must not survive. */
const SECRETS: readonly { name: string; text: string; secret: string }[] = [
  {
    name: "GitHub personal token",
    text: "token ghp_0123456789abcdefghijklmnopqrstuvwxyz1234 used",
    secret: "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
  },
  {
    name: "GitHub OAuth token",
    text: "gho_0123456789abcdefghijklmnopqrstuvwxyz1234",
    secret: "gho_0123456789abcdefghijklmnopqrstuvwxyz1234",
  },
  {
    name: "GitHub server token",
    text: "ghs_0123456789abcdefghijklmnopqrstuvwxyz1234",
    secret: "ghs_0123456789abcdefghijklmnopqrstuvwxyz1234",
  },
  {
    name: "GitHub fine-grained token",
    text: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
    secret: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
  },
  {
    name: "bearer credential",
    text: "Authorization: Bearer abcDEF0123456789.token-value",
    secret: "abcDEF0123456789.token-value",
  },
  {
    name: "model provider key",
    text: "key sk-ant-api03-0123456789abcdefghijklmnop",
    secret: "sk-ant-api03-0123456789abcdefghijklmnop",
  },
  {
    name: "signed token",
    text: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
    secret: "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  },
  {
    name: "private key block",
    text: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----",
    secret: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  },
  {
    name: "cut-off private key block",
    text: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123",
    secret: "MIIEowIBAAKCAQEA0123",
  },
  {
    name: "cookie header",
    text: "Cookie: session=s3cr3tSessionValue; theme=dark",
    secret: "s3cr3tSessionValue",
  },
  {
    name: "set-cookie header",
    text: "Set-Cookie: sid=abc123opaque; HttpOnly",
    secret: "abc123opaque",
  },
  {
    name: "CSRF header",
    text: "X-CSRF-Token: Zm9vYmFyYmF6cXV4",
    secret: "Zm9vYmFyYmF6cXV4",
  },
  {
    name: "CSRF assignment",
    text: "csrf_token=Zm9vYmFyYmF6cXV4",
    secret: "Zm9vYmFyYmF6cXV4",
  },
  {
    name: "signing key assignment",
    text: "signing_key=hunter2hunter2",
    secret: "hunter2hunter2",
  },
  {
    name: "password assignment",
    text: "password: correct-horse-battery",
    secret: "correct-horse-battery",
  },
  {
    name: "hexadecimal key",
    text: "key 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    secret: "9f86d081884c7d659a2feaa0c55ad015",
  },
  {
    name: "base64 key",
    text: "k Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6",
    secret: "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4",
  },
  {
    name: "URL credentials",
    text: "https://user:p4ssw0rd@example.test/path",
    secret: "p4ssw0rd",
  },
  {
    name: "diff header",
    text: "see diff --git a/src/secret.ts b/src/secret.ts\n--- a/src/secret.ts\n+++ b/src/secret.ts\n@@ -1 +1 @@\n-const key = 1",
    secret: "src/secret.ts",
  },
  {
    name: "diff hunk",
    text: "@@ -10,3 +10,4 @@ function f()\n+private line",
    secret: "private line",
  },
  {
    name: "Linux home path",
    text: "read /home/someone/.ssh/id_ed25519 failed",
    secret: "/home/someone",
  },
  {
    name: "macOS home path",
    text: "wrote /Users/someone/Projects/private/file.ts",
    secret: "/Users/someone",
  },
  {
    name: "root home path",
    text: "at /root/.config/token",
    secret: "/root/.config",
  },
  {
    name: "Windows profile path",
    text: String.raw`C:\Users\someone\AppData\file`,
    secret: String.raw`C:\Users\someone`,
  },
  {
    name: "tilde path",
    text: "config ~/.config/jig/hub.json",
    secret: "~/.config",
  },
];

describe("scrub", () => {
  for (const { name, text, secret } of SECRETS)
    test(`removes a ${name}`, () => {
      const scrubbed = scrub(text);
      expect(scrubbed).not.toContain(secret);
      expect(scrubbed).toContain("[redacted]");
    });

  test("keeps ordinary ids, uuids and short words", () => {
    for (const keep of [
      "tracker-read-a",
      "hub.lease.renewed",
      "4bf92f35",
      "123e4567-e89b-12d3-a456-426614174000",
      "unreachable",
    ])
      expect(scrub(keep)).toBe(keep);
  });
});

describe("a projected record", () => {
  const base: LogInput = {
    level: "warn",
    event: "hub.lease.renewal-failed",
    traceId: TRACE,
    spanId: SPAN,
  };

  test("preserves the request's trace and span identifiers", () => {
    const projection = projectLogRecord(
      { ...base, fields: { attempt: 2, held: true, code: "unreachable" } },
      1_765_900_000_000,
      EVENTS,
    );
    expect(projection.entry).toEqual({
      atMs: 1_765_900_000_000,
      level: "warn",
      event: "hub.lease.renewal-failed",
      traceId: TRACE,
      spanId: SPAN,
      fields: { attempt: 2, held: true, code: "unreachable" },
    });
    expect(
      JSON.parse(
        encodeEntry(projection.entry as NonNullable<typeof projection.entry>),
      ),
    ).toMatchObject({ traceId: TRACE, spanId: SPAN });
  });

  test("omits identifiers that are not valid, never repairing or echoing them", () => {
    for (const [traceId, spanId] of [
      [TRACE.toUpperCase(), "A".repeat(16)],
      ["0".repeat(32), "0".repeat(16)],
      [TRACE.slice(1), SPAN.slice(1)],
      ["ghp_0123456789abcdefghijklmnopqrstuvwxyz1234", "/home/someone"],
    ] as const) {
      const entry = projectLogRecord(
        { ...base, traceId, spanId },
        1,
        EVENTS,
      ).entry;
      expect(entry).not.toBeNull();
      expect(entry).not.toHaveProperty("traceId");
      expect(entry).not.toHaveProperty("spanId");
    }
  });

  test("makes no record for an event name that is not a token", () => {
    for (const event of [
      "",
      "Hub.Event",
      "has space",
      "ghp_0123456789abcdefghijklmnopqrstuvwxyz",
      "x".repeat(65),
      "/home/someone/file",
      "{template}",
    ])
      expect(projectLogRecord({ ...base, event }, 1, EVENTS).entry).toBeNull();
  });

  test("an event outside the declared set makes no record", () => {
    expect(
      projectLogRecord(
        { level: "info", event: "hub.undeclared", fields: { count: 1 } },
        1,
        EVENTS,
      ).entry,
    ).toBeNull();
  });

  test("a declared field must hold its declared kind", () => {
    const projection = projectLogRecord(
      {
        ...base,
        fields: {
          attempt: "two" as unknown as number,
          held: "yes" as unknown as string,
          code: "not-a-code",
          count: 1,
          ok: true,
        },
      },
      1,
      EVENTS,
    );
    expect(projection.entry?.fields).toEqual({ count: 1, ok: true });
    expect(projection.droppedFields).toBe(3);
  });

  test("validates and scrubs declared codes and labels too", () => {
    const hostile: LogEventRegistry = {
      "hub.hostile-closed": {
        code: { codes: ["password=hunter2", "unreachable"] },
        label: {
          labels: [
            "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
            "tracker-read-a",
          ],
        },
      },
    };
    const bad = projectLogRecord(
      {
        level: "info",
        event: "hub.hostile-closed",
        fields: {
          code: "password=hunter2",
          label: "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
        },
      },
      1,
      hostile,
    );
    expect(bad.entry?.fields).toEqual({});
    expect(bad.droppedFields).toBe(2);
    const safe = projectLogRecord(
      {
        level: "info",
        event: "hub.hostile-closed",
        fields: { code: "unreachable", label: "tracker-read-a" },
      },
      1,
      hostile,
    );
    // A schema carrying a credential-shaped entry is rejected as a whole.
    expect(safe.entry?.fields).toEqual({});
    expect(safe.droppedFields).toBe(2);
    const clean: LogEventRegistry = {
      "hub.clean-closed": {
        code: { codes: ["unreachable"] },
        label: { labels: ["tracker-read-a"] },
      },
    };
    const kept = projectLogRecord(
      {
        level: "info",
        event: "hub.clean-closed",
        fields: { code: "unreachable", label: "tracker-read-a" },
      },
      1,
      clean,
    );
    expect(kept.entry?.fields).toEqual({
      code: "unreachable",
      label: "tracker-read-a",
    });
    expect(kept.droppedFields).toBe(0);
  });

  test("drops fields whose name says they hold a secret, prose or a location", () => {
    const names = [
      "prompt",
      "userPrompt",
      "diff",
      "patch",
      "commentBody",
      "comment",
      "body",
      "headers",
      "cookie",
      "csrfToken",
      "authorization",
      "signingKey",
      "apiKey",
      "password",
      "secret",
      "token",
      "privatePath",
      "cwd",
      "requestUrl",
      "stack",
      "cause",
      "reason",
      "message",
      "title",
      "env",
      "auth",
      "bearer",
      "nonce",
      "signature",
      "key",
      "pw",
      "sig",
    ];
    const fields = Object.fromEntries(
      names.map((name) => [name, "safe-token"]),
    );
    const projection = projectLogRecord({ ...base, fields }, 1, EVENTS);
    expect(projection.entry?.fields).toEqual({});
    expect(projection.droppedFields).toBe(names.length);
  });

  test("drops common credential field names even when declared in the event schema", () => {
    const deniedNames = [
      "passphrase",
      "passPhrase",
      "pass",
      "userPass",
      "pin",
      "userPin",
      "otp",
      "userOtp",
      "totp",
      "hotp",
      "jwt",
      "userJwt",
      "hmac",
      "requestHmac",
      "accessKey",
      "awsAccessKey",
      "clientKey",
      "pwd",
      "userPwd",
    ];
    const safeNames = [
      "passed",
      "bypass",
      "pinned",
      "signal",
      "breakerKey",
      "snapshotPosition",
    ];
    const schema: LogEventRegistry = {
      "hub.credential-check": Object.fromEntries(
        [...deniedNames, ...safeNames].map((name) => [name, "identifier"]),
      ),
    };
    for (const name of deniedNames) {
      const projection = projectLogRecord(
        {
          ...base,
          event: "hub.credential-check",
          fields: { [name]: "short1" },
        },
        1,
        schema,
      );
      expect(projection.entry?.fields).toEqual({});
      expect(projection.droppedFields).toBe(1);
    }
    const safeFields = Object.fromEntries(
      safeNames.map((name) => [name, "ok-val"]),
    );
    const safeProjection = projectLogRecord(
      { ...base, event: "hub.credential-check", fields: safeFields },
      1,
      schema,
    );
    expect(safeProjection.entry?.fields).toEqual(safeFields);
    expect(safeProjection.droppedFields).toBe(0);
  });

  test("never keeps free text or a value that is not a finite number, flag or token", () => {
    const projection = projectLogRecord(
      {
        ...base,
        fields: {
          note: "the reviewer wrote: please rename the secret function",
          lines: "diff --git a/x b/x",
          where: "/home/someone/work",
          cookieLike: "session=abc; csrf=def",
          nested: { a: 1 } as unknown as string,
          nothing: null as unknown as string,
          infinite: Number.POSITIVE_INFINITY,
          nan: Number.NaN,
          count: 3,
          ok: false,
        },
      },
      1,
      EVENTS,
    );
    expect(projection.entry?.fields).toEqual({ count: 3, ok: false });
  });

  test("drops a credential that arrives in an allowed field and an unlisted field", () => {
    const projection = projectLogRecord(
      {
        ...base,
        fields: {
          code: "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
          scope: "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9v",
          plain: "tracker-read-a",
          accessKey: "hunter2",
          pwd: "hunter2",
        },
      },
      1,
      EVENTS,
    );
    expect(projection.entry?.fields).toEqual({ plain: "tracker-read-a" });
    expect(projection.droppedFields).toBe(4);
    expect(safeToken("tracker-read-a")).toBe("tracker-read-a");
    expect(safeToken("has space")).toBeNull();
  });

  test("bounds the number of fields", () => {
    const fields = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`field${index}`, index]),
    );
    const many: LogEventRegistry = {
      "hub.lease.renewal-failed": Object.fromEntries(
        Array.from(
          { length: 40 },
          (_, index) => [`field${index}`, "finite"] as const,
        ),
      ),
    };
    const projection = projectLogRecord({ ...base, fields }, 1, many);
    expect(Object.keys(projection.entry?.fields ?? {})).toHaveLength(16);
    expect(projection.droppedFields).toBe(24);
  });

  test("a hostile record leaves no canary in the encoded line", () => {
    const canaries = SECRETS.map((entry) => entry.secret);
    const fields: Record<string, string> = {};
    SECRETS.forEach((entry, index) => {
      fields[`field${index}`] = entry.text;
      fields[`prompt${index}`] = entry.text;
    });
    const hostile: LogEventRegistry = {
      "hub.hostile": Object.fromEntries(
        SECRETS.map((_, index) => [`field${index}`, "identifier"] as const),
      ),
    };
    const projection = projectLogRecord(
      { ...base, event: "hub.hostile", fields },
      1,
      hostile,
    );
    const line = encodeEntry(
      projection.entry as NonNullable<typeof projection.entry>,
    );
    for (const canary of canaries) expect(line).not.toContain(canary);
  });
});

test("a work ID is kept whole, also one of UUIDs, and nothing else is", () => {
  const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
  const logged = (workId: string) =>
    projectLogRecord(
      { level: "warn", event: "hub.sample", fields: { workId } },
      1,
      { "hub.sample": { workId: "work-id" } },
    ).entry?.fields.workId;
  for (const workId of [
    "issue:github.com:1001:12",
    "pull:github.com:1001:7",
    `issue:linear:${uuid}:${uuid}`,
  ])
    expect(logged(workId)).toBe(workId);
  for (const workId of [
    "issue:github.com:1001",
    "a sentence about an issue",
    `issue:linear:${uuid}:${"a1".repeat(20)}`,
    `issue:linear:${"a.".repeat(100)}:12`,
  ])
    expect(logged(workId)).toBeUndefined();
});
