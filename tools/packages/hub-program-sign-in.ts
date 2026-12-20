// Scope: signing in inside the installed Hub. No route of the program opens a
// browser session before sign-in through an identity provider is mounted, so a
// preload stands for that route: it asks the running program's own storage,
// the unchanged bundle's `admitSession`, to store one.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const HOUR = 3_600_000;

export function signInInside(cwd: string) {
  const socket = join(cwd, "sign-in.sock");
  const token = "s".repeat(43);
  writeFileSync(
    join(cwd, "sign-in.js"),
    `const { rmSync } = require("node:fs");
const assign = Object.assign;
let opened = 0;
Object.assign = (...parts) => {
  const whole = assign(...parts);
  if (typeof whole?.admitSession !== "function") return whole;
  Object.assign = assign;
  rmSync(${JSON.stringify(socket)}, { force: true });
  Bun.serve({
    unix: ${JSON.stringify(socket)},
    async fetch(request) {
      const now = Temporal.Now.instant().epochMilliseconds;
      const session = {
        principalId: await request.text(),
        sessionHash: ${JSON.stringify(createHash("sha256").update(token).digest("hex"))},
        signedInAtMs: now,
        expiresAtMs: now + ${HOUR},
      };
      opened += 1;
      return Response.json(await whole.admitSession(session, "session-" + opened));
    },
  }).unref();
  return whole;
};
`,
  );
  return {
    preload: ["--preload", "./sign-in.js"],
    /** The cookie's secret once a session is open. */
    token,
    /** The storage decision about a session for this person. */
    async open(principalId: string): Promise<unknown> {
      const answer = await fetch("http://hub/", {
        unix: socket,
        method: "POST",
        body: principalId,
      });
      return await answer.json();
    },
  };
}
