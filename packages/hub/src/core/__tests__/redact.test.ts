import { describe, expect, test } from "bun:test";
import { type LogInput, encodeEntry, projectLogRecord } from "../log-record.ts";
import { safeToken, scrub } from "../redact.ts";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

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
      const entry = projectLogRecord({ ...base, traceId, spanId }, 1).entry;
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
      expect(projectLogRecord({ ...base, event }, 1).entry).toBeNull();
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
    const projection = projectLogRecord({ ...base, fields }, 1);
    expect(projection.entry?.fields).toEqual({});
    expect(projection.droppedFields).toBe(names.length);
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
    );
    expect(projection.entry?.fields).toEqual({ count: 3, ok: false });
  });

  test("redacts a credential that arrives shaped like a token", () => {
    const projection = projectLogRecord(
      {
        ...base,
        fields: {
          code: "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234",
          scope: "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9v",
          plain: "tracker-read-a",
        },
      },
      1,
    );
    expect(projection.entry?.fields).toEqual({
      code: "[redacted]",
      scope: "[redacted]",
      plain: "tracker-read-a",
    });
    expect(safeToken("tracker-read-a")).toBe("tracker-read-a");
    expect(safeToken("has space")).toBeNull();
  });

  test("bounds the number of fields", () => {
    const fields = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`field${index}`, index]),
    );
    const projection = projectLogRecord({ ...base, fields }, 1);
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
    const projection = projectLogRecord(
      { ...base, event: "hub.hostile", fields },
      1,
    );
    const line = encodeEntry(
      projection.entry as NonNullable<typeof projection.entry>,
    );
    for (const canary of canaries) expect(line).not.toContain(canary);
  });
});
