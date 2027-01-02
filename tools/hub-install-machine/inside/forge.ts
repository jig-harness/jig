// Scope: what the installer asks of GitHub, answered inside the machine of the
// walk: who a token belongs to, one repository, and its files for `git clone`.
// It takes every token, so it shows nothing about GitHub's own checks.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

const FILES = "/srv/forge";
const ANSWERS: Record<string, unknown> = {
  "/user": { login: "fixture-user", id: 42 },
  "/repos/acme/app": {
    name: "app",
    full_name: "acme/app",
    id: 2,
    private: true,
    default_branch: "main",
    archived: false,
    owner: { login: "acme", id: 1 },
    permissions: { push: true },
  },
};

Bun.serve({
  hostname: "127.0.0.1",
  port: 443,
  tls: {
    cert: Bun.file("/etc/jig-walk/forge.crt"),
    key: Bun.file("/etc/jig-walk/forge.key"),
  },
  fetch(request) {
    const { pathname } = new URL(request.url);
    const answer = ANSWERS[pathname];
    if (answer !== undefined) return Response.json(answer);
    if (pathname.startsWith("/repos/acme/app/")) return Response.json([]);
    const file = resolve(FILES, `.${pathname}`);
    if (
      file.startsWith(`${FILES}/acme/app.git/`) &&
      existsSync(file) &&
      statSync(file).isFile()
    )
      return new Response(Bun.file(file));
    return new Response("not found\n", { status: 404 });
  },
});
