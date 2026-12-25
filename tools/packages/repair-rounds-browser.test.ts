// Scope: repair rounds whose reviewers and owner are looked at closely, through
// the installed programs: an owner who approves in a real browser, and a
// private member whose access to the repository is known only later.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { readHub, until } from "./hub-sources-fixture.ts";
import {
  BRANCH,
  isSkipped,
  parents,
  PULL,
  replyOf,
  roundsOf,
  SLOW,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planAnswer, planRepair, planResolution, withPull } = roundsOf(
  () => suite,
);

const chromiumPath =
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  chromium.executablePath();
test.skipIf(isSkipped || !existsSync(chromiumPath))(
  "Chromium approves installed repair rounds and refuses a moved head",
  async () => {
    await withPull(
      async (world, serve) => {
        await serve(async () => {
          expect(world.forge.pulls).toHaveLength(1);
        });
        const { program, forge, review } = world;
        const hosts = readHub(program.config.databasePath, (db) =>
          db
            .query(
              "SELECT DISTINCT entity FROM event_record WHERE family='enrollment'",
            )
            .values()
            .flat(),
        );
        const key = join(program.cwd, "browser.key");
        const cert = join(program.cwd, "browser.crt");
        expectSpawnExit(
          Bun.spawnSync([
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-keyout",
            key,
            "-out",
            cert,
          ]),
          0,
          "generate test certificate",
        );
        let hub = { auth: "", feed: "" };
        const frontSecret = "installed-round-fixture-front-secret";
        const frontSecretFile = join(program.cwd, "front-secret");
        writeFileSync(frontSecretFile, frontSecret, { mode: 0o600 });
        using front = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          tls: { key: Bun.file(key), cert: Bun.file(cert) },
          fetch: (request) => {
            const url = new URL(request.url);
            const headers = new Headers(request.headers);
            headers.set("host", url.host);
            headers.set("x-jig-front-secret", frontSecret);
            headers.set("x-jig-viewer", "owner@example.com");
            const upstream = url.pathname.startsWith("/feed/")
              ? hub.feed
              : hub.auth;
            return fetch(new URL(url.pathname + url.search, upstream), {
              method: request.method,
              headers,
              body: request.body,
              signal: request.signal,
            });
          },
        });
        const origin = front.url.origin;
        const browser = await chromium.launch({ executablePath: chromiumPath });
        try {
          await serve(
            async (listeners) => {
              hub = listeners;
              const context = await browser.newContext({
                ignoreHTTPSErrors: true,
              });
              try {
                const page = await context.newPage();
                const detail = page.locator(".publication-review");
                const publish = detail.getByRole("button", {
                  name: "Publish result that changes protected paths",
                  exact: true,
                });
                const work = `${origin}/#work/${encodeURIComponent(PULL)}`;
                const openReview = async () => {
                  const loaded =
                    page.url() === work
                      ? await page.reload()
                      : await page.goto(work);
                  expect(loaded?.status()).toBe(200);
                  await publish.waitFor({ timeout: 20_000 });
                };
                review.open("PRRT_browser", "Please clarify the sample.");
                review.check("FAILURE");
                planAnswer(world, "PRRT_browser", "Clarified it.", {
                  text: "The sample, clarified.\n",
                });
                await world.tell();
                await world.waiting(PULL, "approval");
                await openReview();
                // The pull request shows the change: Work lists only the
                // protected paths it touches.
                expect(await detail.textContent()).toContain(
                  "This result changes protected paths:",
                );
                expect(await detail.textContent()).not.toContain(
                  "Clarified it.",
                );
                expect(await detail.locator("pre, details").count()).toBe(0);
                await page.route(
                  "**/feed/work/publication/decide",
                  async (route) => {
                    const first = await route.fetch();
                    const duplicate = await route.fetch();
                    expect(first.ok()).toBe(true);
                    expect(duplicate.ok()).toBe(true);
                    expect((await duplicate.json()).payload.requestId).toBe(
                      (await first.json()).payload.requestId,
                    );
                    await route.fulfill({ response: first });
                  },
                  { times: 1 },
                );
                await publish.click();
                await world.event("released", PULL);
                expect(forge.pushes).toBe(2);
                expect(review.replies()).toEqual([
                  replyOf("PRRT_browser", "Clarified it."),
                ]);

                // A reply-only round changes no files, so it publishes without
                // approval.
                review.open("PRRT_reply", "What about the example?");
                review.check("SUCCESS");
                planAnswer(world, "PRRT_reply", "It still applies.");
                await world.tell();
                await world.event("released", PULL, 2);
                expect(forge.pushes).toBe(2);
                expect(review.replies().at(-1)).toEqual(
                  replyOf("PRRT_reply", "It still applies."),
                );

                review.check("FAILURE");
                planRepair(world, "The checks pass now.\n");
                await world.tell();
                await world.waiting(PULL, "approval");
                await openReview();
                await publish.click();
                await world.event("released", PULL, 3);
                expect(forge.pushes).toBe(3);
                expect(forge.show(`${BRANCH}:README.md`)).toBe(
                  "The checks pass now.",
                );

                review.check("FAILURE");
                planRepair(world, "This repair became stale.\n");
                await world.tell();
                await world.waiting(PULL, "approval");
                await openReview();
                const moved = forge.commit(BRANCH, "A different head.");
                await publish.click();
                const finished = await world.event("finished", PULL, 4);
                expect(finished?.reason).toContain("branch moved");
                await page.reload({ waitUntil: "domcontentloaded" });
                await detail
                  .getByText(
                    "The pull request’s head or base moved. This round can no longer publish.",
                  )
                  .waitFor({ timeout: 10_000 });
                expect(forge.head(BRANCH)).toBe(moved);
                expect(forge.pushes).toBe(3);

                const conflictHead = forge.commit(
                  BRANCH,
                  "From the pull request.\n",
                  "SIDE.md",
                );
                forge.commit("integration", "From the base.\n", "SIDE.md");
                forge.commit("integration", "From the base.\n", "BASE-NOTE.md");
                const conflictBase = forge.commit(
                  "integration",
                  "The base changed the sample.\n",
                  "README.md",
                );
                planResolution("The sample, with the conflict resolved.", {
                  first:
                    "git checkout --theirs -- SIDE.md; printf '%s\n' 'An extra change.' > EXTRA.md; git add EXTRA.md SIDE.md",
                });
                await world.tell();
                await world.waiting(PULL, "approval");
                await openReview();
                const listed = await detail.locator("li").allTextContents();
                for (const path of ["EXTRA.md", "SIDE.md"])
                  expect(listed).toContain(path);
                // The base branch changed this one alone, not the round.
                expect(listed).not.toContain("BASE-NOTE.md");
                await publish.click();
                await world.event("released", PULL, 5);
                expect(parents(world)).toEqual([conflictHead, conflictBase]);
                expect(forge.pushes).toBe(4);
              } finally {
                await context.close();
              }
            },
            {
              overrides: {
                dashboardOrigin: origin,
                dashboardApprovalHosts: hosts,
                authMode: "both",
                frontSecretFile,
              },
            },
          );
        } finally {
          await browser.close();
        }
      },
      { dashboardApproval: true },
      "integration",
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "an existing private member comment starts one repair after the Hub restarts",
  async () => {
    await withPull(async (world, serve) => {
      const { review, apis } = world;
      const thread = "PRRT_private_member";
      await serve(async () => {
        review.check("SUCCESS");
        review.open(thread, "Please clarify the example.", true);
        await world.tell();
        await world.says(
          "its author’s repository write access could not be verified",
        );
        expect(world.attempts(PULL)).toEqual([]);
      });

      apis.state.rest = (path) =>
        path === `repositories/${REPO_ID}/collaborators/reviewer/permission`
          ? Response.json({
              permission: "write",
              user: { type: "User", login: "reviewer", id: 42 },
            })
          : undefined;
      planAnswer(world, thread, "Clarified it.");
      await serve(async () => {
        // The pull and the comment are unchanged, with no new delivery.
        await world.event("released", PULL);
        expect(review.replies()).toEqual([replyOf(thread, "Clarified it.")]);
        await world.tell();
        await until("the Hub records the reply", () =>
          readHub(
            world.program.config.databasePath,
            (db) =>
              db
                .query(`SELECT json_extract(body, '$.facts.points[0].revision') FROM event_record
                WHERE family='pull-readiness' AND entity=json_array('pull', 41)
                ORDER BY revision DESC LIMIT 1`)
                .values()[0]?.[0] === 2,
          ),
        );
        expect(world.attempts(PULL)).toEqual(["completed"]);
      });
    });
  },
  SLOW,
);
